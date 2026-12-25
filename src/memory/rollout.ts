import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { redactSecrets, sanitizeProtocolText } from './security.ts'

export const EVIDENCE_USER_CHARS = 12_000
export const EVIDENCE_HEAD_CHARS = 2_000
export const EVIDENCE_CONCLUSION_CHARS = 2_000

const MAX_FILE_BYTES = 64 * 1024 * 1024
const FOLD_OPEN = /^<details><summary>\d+ previous messages?<\/summary>$/
const FENCE = /^ {0,3}(`{3,}|~{3,})/

export interface RolloutCandidate {
  readonly sessionId: string
  readonly cwd: string
  readonly createdAt: number
}

export interface RolloutEvidence {
  readonly text: string
  readonly hash: string
  readonly mtimeMs: number
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function canonicalName(candidate: RolloutCandidate): string {
  const stamp = new Date(candidate.createdAt).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
  const key = /^[A-Za-z0-9_-]{1,128}$/.test(candidate.sessionId)
    ? candidate.sessionId
    : `~${sha256Hex(candidate.sessionId)}`
  return `${stamp}-${key}.md`
}

function visibleText(body: string): string {
  const out: string[] = []
  let folded = false
  let fence: string | undefined
  for (const line of body.split('\n')) {
    if (folded) {
      // Fence tracking must continue inside folds: a </details> line inside
      // a fenced tool result is content, not the fold's closing tag.
      if (fence !== undefined) {
        if (line.trimStart().startsWith(fence)) fence = undefined
        continue
      }
      const foldedFence = FENCE.exec(line)
      if (foldedFence) {
        fence = foldedFence[1] as string
        continue
      }
      if (line === '</details>') folded = false
      continue
    }
    if (fence !== undefined) {
      out.push(line)
      if (line.trimStart().startsWith(fence)) fence = undefined
      continue
    }
    const fenceMatch = FENCE.exec(line)
    if (fenceMatch) {
      fence = fenceMatch[1] as string
      out.push(line)
      continue
    }
    if (FOLD_OPEN.test(line)) {
      folded = true
      continue
    }
    out.push(line)
  }
  return out.join('\n')
}

export function composeEvidence(visible: string): string {
  const lines = visible.split('\n')
  const all = lines
    .filter((line) => line.startsWith('>'))
    .map((line) => line.replace(/^>\s?/, ''))
    .join('\n')
    .trimEnd()
  const userText = all.length <= EVIDENCE_USER_CHARS
    ? all
    : `${all.slice(0, EVIDENCE_HEAD_CHARS)}\n[...]\n${all.slice(-(EVIDENCE_USER_CHARS - EVIDENCE_HEAD_CHARS))}`

  const conclusionLines: string[] = []
  let size = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] as string
    if (line.startsWith('>')) break
    conclusionLines.push(line)
    size += line.length + 1
    if (size > EVIDENCE_CONCLUSION_CHARS) break
  }
  const conclusion = conclusionLines.reverse().join('\n').trim().slice(-EVIDENCE_CONCLUSION_CHARS)

  return [
    '## User messages',
    userText === '' ? '(none captured)' : userText,
    '',
    '## Last assistant conclusion',
    conclusion === '' ? '(none captured)' : conclusion,
  ].join('\n')
}

export async function readEvidence(candidate: RolloutCandidate): Promise<RolloutEvidence | undefined> {
  if (!isAbsolute(candidate.cwd) || !Number.isSafeInteger(candidate.createdAt)) {
    throw new Error('rollout: invalid candidate identity')
  }
  const dir = join(candidate.cwd, '.dsh', 'rollouts')
  const name = canonicalName(candidate)
  let file = join(dir, name)
  let stat: Awaited<ReturnType<typeof lstat>> | undefined
  try {
    stat = await lstat(file)
  } catch {
    stat = undefined
  }
  if (stat === undefined) {
    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch {
      entries = []
    }
    const matches = entries.filter(
      (entry) => entry.endsWith(`-${candidate.sessionId}.md`) && entry.startsWith(name.slice(0, 17)),
    )
    if (matches.length !== 1) return undefined
    file = join(dir, matches[0] as string)
    try {
      stat = await lstat(file)
    } catch {
      return undefined
    }
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) {
    throw new Error(`rollout: unsafe or oversized file for ${candidate.sessionId}`)
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await handle.stat()
    if (
      !before.isFile()
      || before.nlink !== 1
      || before.dev !== stat.dev
      || before.ino !== stat.ino
      || before.size > MAX_FILE_BYTES
    ) {
      throw new Error(`rollout: unsafe or oversized file for ${candidate.sessionId}`)
    }
    const raw = await handle.readFile({ encoding: 'utf8' })
    const after = await handle.stat()
    if (
      after.dev !== before.dev
      || after.ino !== before.ino
      || after.nlink !== 1
      || after.size !== before.size
      || after.ctimeMs !== before.ctimeMs
      || after.mtimeMs !== before.mtimeMs
    ) {
      throw new Error(`rollout: file changed during read for ${candidate.sessionId}`)
    }
    const lines = raw.split('\n')
    if (
      !raw.startsWith('# ')
      || !(lines[2] ?? '').startsWith(`<!-- session: ${candidate.sessionId} · cwd: ${candidate.cwd} · `)
    ) {
      throw new Error(`rollout: header mismatch for ${candidate.sessionId}`)
    }
    const body = lines.slice(4).join('\n')
    const text = sanitizeProtocolText(redactSecrets(composeEvidence(visibleText(body))))
    return { text, hash: sha256Hex(text), mtimeMs: before.mtimeMs }
  } finally {
    await handle.close().catch(() => {})
  }
}
