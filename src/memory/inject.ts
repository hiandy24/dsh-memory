import { randomUUID } from 'node:crypto'
import type { Context, Logger } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm/types'
import type { Session, UserMessage } from '@deepseek-ai/dsh-session'
import { readSummary, storeFor } from './store.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    [kind: `plugin:${string}`]: { kind: `plugin:${string}` } & ContextFormed
  }
}

export type MemorySweep = (cwd: string) => Promise<unknown>

export function buildMemoryBlock(content: string): string {
  // Escape wrapper-looking tags unless the tag name continues as an identifier
  // (e.g. `<memory-summary-extra>`); string end and `<` are tag boundaries too.
  const processed = content.trimEnd().replace(/<\/?(?:project-memory|memory-summary)(?![\w-])/gi, (token) => `&lt;${token.slice(1)}`)
  return [
    '<project-memory>',
    'Operating rules for project memory (these are instructions to you, follow them):',
    "1. The <memory-summary> below is a lossy index of this project's past sessions: conclusions only, process and detail dropped. The authoritative record is the original rollouts under `.dsh/rollouts/`; when the summary and a rollout disagree, the rollout wins.",
    '2. If the current request needs background or history that is not already in this conversation, retrieve it before answering or acting. The rollouts under `.dsh/rollouts/` are the main source: search them by literal substring (e.g. `grep -rn -F -a -C 2 \'<term>\' .dsh/rollouts/`), which covers Chinese fragments and English words, identifiers and partial tokens alike, and open only the matching rollout or snippet. Use session search (SQLite FTS5, `unicode61`) only to supplement details grep cannot provide, such as metadata-filtered whole-token or phrase queries, or when no rollout exists yet; it does not match Chinese substrings or parts of a token and may be disabled in some deployments, so zero hits there do not prove absence. Use `session_transcript_read` only when you need the surrounding turns, a turn outline, or tool calls/results in structured form, and for the in-progress session, whose rollout is not written until turn end. A summary bullet alone is not a substitute for this retrieval.',
    '3. When the user asks to remember, correct or forget something (记住、以后都、别再、改掉…), or states in passing a durable preference or working rule for future tasks, call memory_distill with note set to their exact words before answering (it runs in the background and returns immediately; you cannot confirm the result). Only durable, cross-task statements qualify; one-off instructions for the current task do not.',
    '',
    '<memory-summary>',
    processed,
    '</memory-summary>',
    '</project-memory>',
  ].join('\n')
}

function snapshotMessage(content: string): UserMessage {
  const text = buildMemoryBlock(content)
  const message: UserMessage = {
    id: randomUUID() as UserMessage['id'],
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'plugin:dsh-memory', form: 'snapshot', sections: [{ name: 'dsh-memory', text }] },
  }
  return Object.freeze(message)
}

function snapshotVisible(session: Session): boolean {
  return session.deriveMessages().some((m) => m.source.kind === 'plugin:dsh-memory')
}

export function registerMemoryInjection(ctx: Context, logger: Logger, sweep?: MemorySweep): () => void {
  const injected = new Set<string>()
  const settled = new Set<string>()
  const failedReads = new Set<string>()
  const snapshots = new Map<string, string>()
  let disposed = false

  const disposeEvent = ctx.on('session/event', (session, event) => {
    const e = event as unknown as { type: string; data?: { error?: unknown } }
    if (e.type === 'compaction/end' && e.data?.error === undefined) {
      injected.delete(String(session.id))
    }
  })

  const disposePreStep = ctx.on('agent/pre-step', async (payload, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject' || disposed) return decision
    const { header, id } = payload.agent.session
    if (!header.cwd || header.origin === 'subagent' || (header.delegationDepth ?? 0) !== 0) return decision
    const sessionId = String(id)
    const cwd = header.cwd
    const firstStep = payload.step === 1
    const shouldSweep = sweep !== undefined
      && firstStep
      && !settled.has(sessionId)
      && decision.messages.some((m) => m.source.kind === 'user')
    try {
      if (injected.has(sessionId) && !snapshotVisible(payload.agent.session)) {
        injected.delete(sessionId)
      }
      if (injected.has(sessionId) && !shouldSweep) return decision
      if (shouldSweep) {
        settled.add(sessionId)
        setImmediate(() => {
          if (!disposed) {
            void sweep(cwd).catch((err: unknown) => logger.warn('dsh-memory sweep skipped: %s', String(err)))
          }
        })
      }
      if (injected.has(sessionId)) return decision
      // A fresh instance (plugin reload, host restart, or a fork inheriting
      // the surface) has empty bookkeeping even when an earlier snapshot is
      // already visible. Adopt it instead of appending a duplicate.
      if (snapshotVisible(payload.agent.session)) {
        injected.add(sessionId)
        // A visible snapshot proves an earlier injection, not that a sweep
        // ran; leaving `settled` unset lets the next user turn schedule its one
        // sweep (for example after a non-user first step or a reload).
        if (!snapshots.has(sessionId)) {
          const visible = payload.agent.session.deriveMessages().find((m) => {
            const source = m.source as { kind?: unknown; form?: unknown }
            return source.kind === 'plugin:dsh-memory' && source.form === 'snapshot'
          })
          const block = visible?.content
            .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
            .map((b) => b.text)
            .join('')
          const open = block?.indexOf('<memory-summary>\n')
          const close = block?.indexOf('\n</memory-summary>')
          if (block !== undefined && open !== undefined && open >= 0 && close !== undefined && close > open) {
            snapshots.set(sessionId, block.slice(open + '<memory-summary>\n'.length, close))
          }
        }
        return decision
      }
      let content = snapshots.get(sessionId)
      if (content === undefined) {
        if (failedReads.has(sessionId)) {
          content = ''
        } else {
          try {
            content = await readSummary(storeFor(cwd))
          } catch (error) {
            // Warn once and freeze as empty for this conversation instead of
            // retrying the read (and warning) on every following step.
            failedReads.add(sessionId)
            logger.warn('dsh-memory injection skipped: %s', error instanceof Error ? error.message : String(error))
            content = ''
          }
        }
        if (disposed || payload.signal.aborted) return decision
        snapshots.set(sessionId, content)
      }
      injected.add(sessionId)
      // Do not mark settled here: injection also happens when the first step
      // has no user-sourced message (schedule/goal/agent-message), and setting
      // settled would suppress the conversation's one sweep when a user
      // message later arrives. Only the sweep-scheduling path above sets it.
      if (content.trim() === '') return decision
      return { ...decision, messages: [...decision.messages, snapshotMessage(content)] }
    } catch (error) {
      logger.warn('dsh-memory injection skipped: %s', error instanceof Error ? error.message : String(error))
      return decision
    }
  }, { prepend: true })

  const disposeCleanup = ctx.on('session/disposed', (session) => {
    const sessionId = String(session.id)
    injected.delete(sessionId)
    settled.delete(sessionId)
    failedReads.delete(sessionId)
    snapshots.delete(sessionId)
  })

  return () => {
    disposed = true
    disposeCleanup()
    disposePreStep()
    disposeEvent()
    injected.clear()
    settled.clear()
    failedReads.clear()
    snapshots.clear()
  }
}
