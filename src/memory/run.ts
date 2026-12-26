import { rm } from 'node:fs/promises'
import type { Logger } from '@deepseek-ai/cordis'
import type { SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import { requestText, type LlmRoute } from './llm.ts'
import { NO_CHANGES, buildSummaryPrompt, normalizeSummary } from './prompt.ts'
import { readEvidence, type RolloutCandidate } from './rollout.ts'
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
  readonly mtime: number
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function topLevelSessions(input: RunInput, storeKey: string): Promise<RolloutCandidate[]> {
  const archived = new Set(input.archivedSessionIds.map((value) => String(value)))
  const records = await input.sessionQuery.listSessions()
  const out: RolloutCandidate[] = []
  for (const record of records) {
    const header = record.header
    if (archived.has(String(header.id))) continue
    if (header.origin === 'subagent') continue
    if ((header.delegationDepth ?? 0) !== 0) continue
    if (header.isSeeded === true) continue
    if (header.cwd === undefined || !Number.isSafeInteger(header.createdAt)) continue
    if (storeFor(header.cwd).key !== storeKey) continue
    out.push({ sessionId: String(header.id), cwd: header.cwd, createdAt: header.createdAt })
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
  const changed: ChangedSession[] = []
  for (const candidate of candidates) {
    let evidence: Awaited<ReturnType<typeof readEvidence>>
    try {
      evidence = await readEvidence(candidate)
    } catch (err) {
      skipped++
      input.logger.warn('dsh-memory: rollout skipped for %s: %s', candidate.sessionId, errorMessage(err))
      continue
    }
    if (evidence === undefined) {
      skipped++
      continue
    }
    if (state.sessions[candidate.sessionId]?.hash === evidence.hash) {
      skipped++
      continue
    }
    changed.push({
      sessionId: candidate.sessionId,
      occurredAt: evidence.mtimeMs,
      text: evidence.text,
      hash: evidence.hash,
      mtime: evidence.mtimeMs,
    })
  }

  changed.sort((l, r) => r.mtime - l.mtime)
  const selected = changed.slice(0, MAX_SESSIONS_PER_RUN)
  const note = input.note === undefined ? '' : sanitizeAndRedact(input.note)

  if (selected.length === 0 && note === '') {
    return { summaryBytes: memoryBytes(summary), changed: 0, skipped, noChange: true }
  }

  const prompts = buildSummaryPrompt({
    summary,
    sessions: selected.map((s) => ({ sessionId: s.sessionId, occurredAt: s.occurredAt, text: s.text })),
    ...(note === '' ? {} : { note }),
  })

  let output: string | undefined
  let rejection = ''
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const userText = attempt === 0
        ? prompts.user
        : `${prompts.user}\n\nYour previous reply was rejected: ${rejection}\nReturn the complete summary again, at most ${SUMMARY_TARGET_BYTES} UTF-8 bytes (hard limit ${SUMMARY_MAX_BYTES}); merge duplicate items and drop the least durable ones.`
      const raw = await requestText(input.llm, {
        route: input.route,
        system: prompts.system,
        userText,
        sessionId: selected[0]?.sessionId,
        maxTokens: MAX_TOKENS,
        signal: input.signal,
      })
      const normalized = normalizeSummary(raw)
      if (normalized === NO_CHANGES) {
        output = NO_CHANGES
        break
      }
      // normalizeSummary already sanitized protocol/invisible text, so
      // redaction runs after sanitization and keeps the trailing newline.
      const redacted = redactSecrets(normalized)
      const bytes = memoryBytes(redacted)
      if (bytes > SUMMARY_MAX_BYTES) {
        throw new Error(`dsh-memory: summary is ${bytes} bytes after redaction, over the ${SUMMARY_MAX_BYTES} byte limit; nothing was written.`)
      }
      output = redacted
      break
    } catch (err) {
      input.signal.throwIfAborted()
      rejection = errorMessage(err)
      if (attempt === 1) throw err
    }
  }

  if (output === undefined) {
    throw new Error('dsh-memory: no summary produced')
  }
  input.signal.throwIfAborted()

  const next: MemoryState = { version: 1, sessions: { ...state.sessions } }
  const at = (input.now ?? Date.now)()
  for (const item of selected) {
    next.sessions[item.sessionId] = { hash: item.hash, at }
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
