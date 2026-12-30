import { rm } from 'node:fs/promises'
import type { Logger } from '@deepseek-ai/cordis'
import type { SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import { requestText, type LlmRoute } from './llm.ts'
import { NO_CHANGES, buildSummaryPrompt, normalizeSummary } from './prompt.ts'
import { MESSAGE_BREAK, readEvidence, type RolloutCandidate } from './rollout.ts'
import { redactSecrets, sanitizeAndRedact } from './security.ts'
import {
  SUMMARY_MAX_BYTES,
  SUMMARY_TARGET_BYTES,
  memoryBytes,
  readState,
  readSummary,
  storeFor,
  writeState,
  writeSummary,
  type MemoryState,
} from './store.ts'

export const MAX_SESSIONS_PER_RUN = 2
export const BATCH_CHARS = 32_000

const MAX_TOKENS = 32_000

export interface RunInput {
  readonly llm: Parameters<typeof requestText>[0]
  readonly sessionQuery: SessionQueryEngine
  readonly archivedSessionIds: readonly unknown[]
  readonly cwd: string
  readonly route: LlmRoute
  readonly note?: string
  readonly signal: AbortSignal
  readonly logger: Logger
  readonly now?: () => number
}

export interface RunResult {
  readonly summaryBytes: number
  readonly changed: number
  readonly skipped: number
  readonly noChange: boolean
}

interface ChangedSession {
  readonly sessionId: string
  readonly occurredAt: number
  readonly text: string
  readonly hash: string
  readonly fingerprint: string
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function topLevelSessions(input: RunInput, storeKey: string): Promise<RolloutCandidate[]> {
  const archived = new Set(input.archivedSessionIds.map((value) => String(value)))
  const records = await input.sessionQuery.listSessions(input.signal)
  const out: RolloutCandidate[] = []
  for (const record of records) {
    const header = record !== null && typeof record === 'object'
      ? (record as { header?: unknown }).header
      : undefined
    if (
      typeof header !== 'object'
      || header === null
      || Array.isArray(header)
      || typeof (header as { id?: unknown }).id !== 'string'
      || (header as { id: string }).id === ''
      || typeof (header as { cwd?: unknown }).cwd !== 'string'
      || (header as { cwd: string }).cwd === ''
      || !Number.isSafeInteger((header as { createdAt?: unknown }).createdAt)
      || ((header as { origin?: unknown }).origin !== undefined && typeof (header as { origin?: unknown }).origin !== 'string')
      || ((header as { delegationDepth?: unknown }).delegationDepth !== undefined && !Number.isSafeInteger((header as { delegationDepth?: unknown }).delegationDepth))
      || ((header as { isSeeded?: unknown }).isSeeded !== undefined && typeof (header as { isSeeded?: unknown }).isSeeded !== 'boolean')
    ) continue
    const validHeader = header as {
      id: string
      cwd: string
      createdAt: number
      origin?: string
      delegationDepth?: number
      isSeeded?: boolean
    }
    if (archived.has(validHeader.id)) continue
    if (validHeader.origin === 'subagent') continue
    if ((validHeader.delegationDepth ?? 0) !== 0) continue
    if (validHeader.isSeeded === true) continue
    if (storeFor(validHeader.cwd).key !== storeKey) continue
    out.push({ sessionId: validHeader.id, cwd: validHeader.cwd, createdAt: validHeader.createdAt })
  }
  return out
}

async function runOnce(input: RunInput): Promise<RunResult> {
  input.signal.throwIfAborted()
  const store = storeFor(input.cwd)
  const state = await readState(store)
  const summary = await readSummary(store)
  const candidates = await topLevelSessions(input, store.key)

  let skipped = 0
  let refreshed = false
  const changed: ChangedSession[] = []
  for (const candidate of candidates) {
    const consumed = state.sessions[candidate.sessionId]
    let evidence: Awaited<ReturnType<typeof readEvidence>>
    try {
      evidence = await readEvidence(candidate, consumed)
    } catch (err) {
      skipped++
      input.logger.warn('dsh-memory: rollout skipped for %s: %s', candidate.sessionId, errorMessage(err))
      continue
    }
    if (evidence === undefined) {
      skipped++
      continue
    }
    if (consumed?.hash === evidence.hash) {
      consumed.fingerprint = evidence.fingerprint
      refreshed = true
      skipped++
      continue
    }
    changed.push({
      sessionId: candidate.sessionId,
      occurredAt: evidence.mtimeMs,
      text: evidence.text,
      hash: evidence.hash,
      fingerprint: evidence.fingerprint,
    })
    // Full evidence can be large. Retain only the two newest candidates.
    changed.sort((l, r) => r.occurredAt - l.occurredAt)
    if (changed.length > MAX_SESSIONS_PER_RUN) changed.pop()
  }

  const selected = changed.reverse()
  const note = input.note === undefined ? '' : sanitizeAndRedact(input.note)

  if (selected.length === 0 && note === '') {
    input.signal.throwIfAborted()
    if (refreshed) await writeState(store, state)
    return { summaryBytes: memoryBytes(summary), changed: 0, skipped, noChange: true }
  }

  // Keep intermediate summaries in memory. Publish and consume only after all
  // parts succeed; NO_CHANGES on a later part must not discard earlier edits.
  let draft = summary
  for (const sessions of evidenceBatches(selected)) {
    input.signal.throwIfAborted()
    const result = await mergeBatch(input, buildSummaryPrompt({
      summary: draft, sessions, ...(note === '' ? {} : { note }),
    }), sessions[0]?.sessionId)
    if (result !== NO_CHANGES) draft = result
  }
  const output = draft === summary ? NO_CHANGES : draft
  input.signal.throwIfAborted()

  const next: MemoryState = { version: 1, sessions: { ...state.sessions } }
  const at = (input.now ?? Date.now)()
  for (const item of selected) {
    next.sessions[item.sessionId] = { hash: item.hash, at, fingerprint: item.fingerprint }
  }

  if (output === NO_CHANGES) {
    await writeState(store, next)
    return { summaryBytes: memoryBytes(summary), changed: selected.length, skipped, noChange: true }
  }

  await writeSummary(store, output)
  try {
    await writeState(store, next)
  } catch (error) {
    // Publishing the summary first keeps evidence from being marked consumed
    // when the summary write fails. If the state publish fails after that,
    // restore the previous summary so the run remains fail-closed.
    try {
      if (summary === '') {
        await rm(store.summaryPath, { force: true })
      } else {
        await writeSummary(store, summary)
      }
    } catch (rollbackError) {
      input.logger.warn(
        'dsh-memory: failed to restore the previous memory summary after a state write failure: %s',
        errorMessage(rollbackError),
      )
    }
    throw error
  }
  input.logger.info('dsh-memory: merged %d session(s) into %s', selected.length, store.summaryPath)
  return { summaryBytes: memoryBytes(output), changed: selected.length, skipped, noChange: false }
}

function* evidenceBatches(selected: ChangedSession[]): Generator<ChangedSession[]> {
  if (selected.reduce((n, s) => n + s.text.length, 0) <= BATCH_CHARS) {
    yield selected // Includes note-only runs.
    return
  }
  for (const session of selected) {
    const text = session.text
    let start = 0
    while (start < text.length) {
      let end = start + BATCH_CHARS
      if (end < text.length) {
        const window = text.slice(start, end)
        const boundary = window.lastIndexOf(MESSAGE_BREAK)
        if (boundary >= 0) end = start + boundary + MESSAGE_BREAK.length
        else if (window.lastIndexOf('\n') > BATCH_CHARS / 2) end = start + window.lastIndexOf('\n') + 1
        else if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--
      }
      const prefix = start === 0 ? '' : '## Same session continued (may start inside pasted material)\n'
      yield [{ ...session, text: prefix + text.slice(start, end) }]
      start = end
    }
  }
}

async function mergeBatch(input: RunInput, prompts: ReturnType<typeof buildSummaryPrompt>, sessionId: string | undefined): Promise<string> {
  let rejection = ''
  for (let attempt = 0; attempt < 2; attempt++) {
    let receivedText = false
    try {
      const userText = attempt === 0
        ? prompts.user
        : `${prompts.user}\n\nYour previous reply was rejected: ${rejection}\nReturn the complete summary again, at most ${SUMMARY_TARGET_BYTES} UTF-8 bytes (hard limit ${SUMMARY_MAX_BYTES}); merge duplicate items and drop the least durable ones.`
      const raw = await requestText(input.llm, {
        route: input.route,
        system: prompts.system,
        userText,
        sessionId,
        maxTokens: MAX_TOKENS,
        signal: input.signal,
      })
      receivedText = true
      const normalized = normalizeSummary(raw)
      if (normalized === NO_CHANGES) return NO_CHANGES
      // normalizeSummary already sanitized protocol/invisible text, so
      // redaction runs after sanitization and keeps the trailing newline.
      const redacted = redactSecrets(normalized)
      const bytes = memoryBytes(redacted)
      if (bytes > SUMMARY_MAX_BYTES) {
        throw new Error(`dsh-memory: summary is ${bytes} bytes after redaction, over the ${SUMMARY_MAX_BYTES} byte limit; nothing was written.`)
      }
      return redacted
    } catch (err) {
      input.signal.throwIfAborted()
      // Transport errors may contain request details. Only local validation
      // messages belong in a model prompt.
      rejection = receivedText ? errorMessage(err) : 'The previous model call did not complete successfully.'
      if (attempt === 1) throw err
    }
  }

  throw new Error('dsh-memory: no summary produced')
}

// Reload-safe: a plugin reload re-imports this module with a fresh locks map,
// which would let a new sweep run concurrently with a still in-flight sweep
// from the previous instance and interleave summary/state publishes. Sharing
// the map through globalThis (process lifetime) keeps serialization intact.
const RUN_LOCKS = Symbol.for('@hiandy24/dsh-memory:run-locks')
const locks = ((globalThis as unknown as Record<symbol, Map<string, Promise<unknown>>>)[RUN_LOCKS] ??=
  new Map<string, Promise<unknown>>())

export function updateMemory(input: RunInput): Promise<RunResult> {
  const key = storeFor(input.cwd).key
  const previous = locks.get(key) ?? Promise.resolve()
  const next = previous.then(() => runOnce(input))
  const tail: Promise<unknown> = next.then(() => undefined, () => undefined)
  locks.set(key, tail)
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key)
  })
  return next
}
