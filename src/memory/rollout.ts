import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { redactSecrets, sanitizeProtocolText } from './security.ts'

export const MESSAGE_BREAK = '\n--- next user message ---\n'
export const EVIDENCE_CONCLUSION_CHARS = 2_000

const MAX_FILE_BYTES = 64 * 1024 * 1024
const FOLD_OPEN = /^<details><summary>\d+ previous messages?<\/summary>$/
const FENCE = /^ {0,3}(`{3,}|~{3,})/
const USER_MARKER = '<!-- dsh-memory:user -->'
const NO_USER_MARKER = '<!-- dsh-memory:no-user -->'

export interface RolloutCandidate {
  readonly sessionId: string
  readonly cwd: string
  readonly createdAt: number
}

export interface RolloutEvidence {
  readonly text: string
  readonly hash: string
  readonly fingerprint: string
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

function isUserMarkerAt(lines: readonly string[], index: number): boolean {
  return lines[index] === USER_MARKER && (lines[index + 1]?.startsWith('>') ?? false)
}

function hasUserMarker(body: string): boolean {
  const lines = body.split('\n')
  let folded = false
  let fence: string | undefined
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] as string
    if (folded) {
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
      if (line.trimStart().startsWith(fence)) fence = undefined
      continue
    }
    const fenceMatch = FENCE.exec(line)
    if (fenceMatch) {
      fence = fenceMatch[1] as string
      continue
    }
    if (line === NO_USER_MARKER || isUserMarkerAt(lines, index)) return true
    if (FOLD_OPEN.test(line)) {
      folded = true
      continue
    }
  }
  return false
}

interface EvidenceLine {
  readonly text: string
  readonly user: boolean
  readonly stop: boolean
}

function scanVisible(body: string, markerMode: boolean): EvidenceLine[] {
  const entries: EvidenceLine[] = []
  let folded = false
  let fence: string | undefined
  let markerUserBlock = false
  const push = (line: string, user: boolean, stop: boolean): void => {
    entries.push({ text: line, user, stop })
  }
  const lines = body.split('\n')
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] as string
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
      if (markerMode) push(line, false, false)
      else push(line, line.startsWith('>'), line.startsWith('>'))
      if (line.trimStart().startsWith(fence)) fence = undefined
      continue
    }
    const fenceMatch = FENCE.exec(line)
    if (fenceMatch) {
      fence = fenceMatch[1] as string
      markerUserBlock = false
      if (markerMode) push(line, false, false)
      else push(line, line.startsWith('>'), line.startsWith('>'))
      continue
    }
    if (markerMode && line === NO_USER_MARKER) {
      markerUserBlock = false
      push(line, false, true)
      continue
    }
    if (markerMode && isUserMarkerAt(lines, index)) {
      markerUserBlock = true
      push(line, false, true)
      continue
    }
    if (FOLD_OPEN.test(line)) {
      folded = true
      markerUserBlock = false
      continue
    }
    if (markerMode && markerUserBlock && line.startsWith('>')) {
      push(line, true, true)
      continue
    }
    if (markerMode) {
      markerUserBlock = false
      push(line, false, false)
      continue
    }
    const isUser = line.startsWith('>')
    push(line, isUser, isUser)
  }
  return entries
}

function composeEvidenceFromEntries(entries: readonly EvidenceLine[]): string {
  const messages: string[] = []
  let lines: string[] = []
  for (const entry of entries) {
    if (entry.user) lines.push(entry.text.replace(/^>\s?/, ''))
    else if (lines.length) {
      messages.push(lines.join('\n'))
      lines = []
    }
  }
  if (lines.length) messages.push(lines.join('\n'))
  // Preserve the old representation (and consumed hashes) for short sessions.
  const plain = messages.join('\n').trimEnd()
  const userText = plain.length <= 12_000 ? plain : messages.join(MESSAGE_BREAK).trimEnd()

  const conclusionLines: string[] = []
  let size = 0
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as EvidenceLine
    if (entry.stop) break
    conclusionLines.push(entry.text)
    size += entry.text.length + 1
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

export function composeEvidence(visible: string): string {
  return composeEvidenceFromEntries(scanVisible(visible, hasUserMarker(visible)))
}

export async function readEvidence(
  candidate: RolloutCandidate,
  consumed?: { hash: string; fingerprint?: string },
): Promise<RolloutEvidence | undefined> {
  if (!isAbsolute(candidate.cwd) || !Number.isSafeInteger(candidate.createdAt)) {
    throw new Error('rollout: invalid candidate identity')
  }
  const dir = join(candidate.cwd, '.dsh', 'rollouts')
  const name = canonicalName(candidate)
  let file = join(dir, name)
  let stat: BigIntStats | undefined
  try {
    stat = await lstat(file, { bigint: true })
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
      stat = await lstat(file, { bigint: true })
    } catch {
      return undefined
    }
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) {
    throw new Error(`rollout: unsafe or oversized file for ${candidate.sessionId}`)
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await handle.stat({ bigint: true })
    if (
      !before.isFile()
      || before.nlink !== 1n
      || before.dev !== stat.dev
      || before.ino !== stat.ino
      || before.size > MAX_FILE_BYTES
    ) {
      throw new Error(`rollout: unsafe or oversized file for ${candidate.sessionId}`)
    }
    // Bump the tag when extraction or redaction semantics change. Only trust
    // metadata from the checked descriptor, bound to the consumed evidence.
    const fingerprint = (hash: string) => sha256Hex(JSON.stringify([
      'evidence-v2', candidate.sessionId, candidate.cwd, candidate.createdAt, file, hash,
      `${before.dev}:${before.ino}:${before.size}:${before.ctimeNs}:${before.mtimeNs}`,
    ]))
    if (consumed?.fingerprint && consumed.fingerprint === fingerprint(consumed.hash)) return undefined
    const raw = await handle.readFile({ encoding: 'utf8' })
    const after = await handle.stat({ bigint: true })
    if (
      after.dev !== before.dev
      || after.ino !== before.ino
      || after.nlink !== 1n
      || after.size !== before.size
      || after.ctimeNs !== before.ctimeNs
      || after.mtimeNs !== before.mtimeNs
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
    const text = redactSecrets(sanitizeProtocolText(composeEvidence(body)))
    const hash = sha256Hex(text)
    return { text, hash, fingerprint: fingerprint(hash), mtimeMs: Number(before.mtimeNs) / 1e6 }
  } finally {
    await handle.close().catch(() => {})
  }
}
