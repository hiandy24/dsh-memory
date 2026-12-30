import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const SUMMARY_MAX_BYTES = 12 * 1024
export const SUMMARY_TARGET_BYTES = 10 * 1024
export const STATE_VERSION = 1

export function memoryBytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

export interface MemoryStore {
  readonly key: string
  readonly root: string
  readonly summaryPath: string
  readonly statePath: string
}

export interface MemoryState {
  version: number
  sessions: Record<string, { hash: string; at: number; fingerprint?: string }>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalidState(): never {
  throw new Error('dsh-memory: invalid or unsupported memory state; nothing was written.')
}

function validateState(parsed: unknown): MemoryState {
  if (!isRecord(parsed) || parsed.version !== STATE_VERSION || !isRecord(parsed.sessions)) invalidState()
  for (const [sessionId, entry] of Object.entries(parsed.sessions)) {
    if (sessionId === '' || !isRecord(entry)) invalidState()
    const keys = Object.keys(entry)
    if (keys.some((key) => key !== 'hash' && key !== 'at' && key !== 'fingerprint')) invalidState()
    if (typeof entry.hash !== 'string' || entry.hash === '' || !Number.isSafeInteger(entry.at)) invalidState()
    if (Object.hasOwn(entry, 'fingerprint') && typeof entry.fingerprint !== 'string') invalidState()
  }
  return { version: STATE_VERSION, sessions: parsed.sessions as MemoryState['sessions'] }
}

export function dshHome(): string {
  const raw = process.env.DSH_HOME?.trim()
  return raw ? resolve(raw) : join(homedir(), '.dsh')
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

function parseUrlOrigin(candidate: string): { host: string; path: string } | undefined {
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return undefined
  }
  const scheme = parsed.protocol.slice(0, -1).toLowerCase()
  const port = parsed.port
  const defaultPort = (scheme === 'http' && port === '80')
    || (scheme === 'https' && port === '443')
    || (scheme === 'ssh' && port === '22')
    || (scheme === 'git' && port === '9418')
  // URL already strips known default ports (http/https); the explicit check
  // covers non-special schemes such as ssh and git.
  return {
    host: (defaultPort ? parsed.hostname : parsed.host).toLowerCase(),
    path: parsed.pathname,
  }
}

function normalizeOrigin(raw: string): string | undefined {
  const text = raw.trim()
  if (text === '') return undefined
  let host: string
  let path: string
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    const parsed = parseUrlOrigin(text)
    if (parsed === undefined) return undefined
    host = parsed.host
    path = parsed.path
  } else {
    const scp = /^[^@\s]+@([^:\s]+):(.+)$/.exec(text)
    if (scp !== null) {
      host = (scp[1] as string).toLowerCase()
      path = scp[2] as string
    } else {
      // Scheme-less host/path origins are still URLs in practice.
      const parsed = parseUrlOrigin(`https://${text}`)
      if (parsed === undefined) return undefined
      host = parsed.host
      path = parsed.path
    }
  }
  // Remove trailing slashes before stripping `.git`, then any slash exposed
  // by removing `.git` (for `/repo/.git`).
  const normalizedPath = path
    .normalize('NFC')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
  if (host === '' || normalizedPath === '') return undefined
  return `${host}/${normalizedPath}`
}

function originOf(cwd: string): string | undefined {
  try {
    const raw = execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      timeout: 3_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return normalizeOrigin(raw)
  } catch {
    return undefined
  }
}

export function projectKey(cwd: string): string {
  const base = resolve(cwd)
  const cached = projectKeyCache.get(base)
  if (cached !== undefined) return cached
  const origin = originOf(base)
  // A failed origin lookup (no git, timeout, ...) falls back to the path hash
  // without caching it: a transient failure must not pin the fallback key for
  // the whole process lifetime while other processes use the origin key.
  if (origin === undefined) return shortHash(base)
  const key = shortHash(origin)
  projectKeyCache.set(base, key)
  return key
}

// originOf shells out to git synchronously; cache per resolved cwd so repeated
// storeFor() calls on the sweep/injection paths do not block the event loop.
const projectKeyCache = new Map<string, string>()

export function storeFor(cwd: string): MemoryStore {
  const key = projectKey(cwd)
  const root = join(dshHome(), 'memory', key)
  return {
    key,
    root,
    summaryPath: join(root, 'memory_summary.md'),
    statePath: join(root, 'state.json'),
  }
}

export async function readSummary(store: MemoryStore): Promise<string> {
  try {
    return await readFile(store.summaryPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw err
  }
}

export async function readState(store: MemoryStore): Promise<MemoryState> {
  try {
    const parsed: unknown = JSON.parse(await readFile(store.statePath, 'utf8'))
    return validateState(parsed)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: STATE_VERSION, sessions: {} }
    if (err instanceof SyntaxError) throw new Error('dsh-memory: invalid memory state JSON; nothing was written.')
    throw err
  }
}

async function writeAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  const handle = await open(temporary, 'wx', 0o600)
  try {
    await handle.writeFile(content, 'utf8')
  } catch (err) {
    await rm(temporary, { force: true }).catch(() => {})
    throw err
  } finally {
    await handle.close().catch(() => {})
  }
  try {
    await rename(temporary, path)
  } catch (err) {
    await rm(temporary, { force: true })
    throw err
  }
}

export async function writeSummary(store: MemoryStore, text: string): Promise<void> {
  await writeAtomic(store.summaryPath, text)
}

export async function writeState(store: MemoryStore, state: MemoryState): Promise<void> {
  await writeAtomic(store.statePath, JSON.stringify(state, null, 2) + '\n')
}
