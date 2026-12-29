import type { Context } from '@deepseek-ai/cordis'
import type { SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { LlmRoute } from './llm.ts'
import { updateMemory } from './run.ts'
import { storeFor } from './store.ts'
import { sanitizeAndRedact } from './security.ts'

const RUN_TIMEOUT_MS = 300_000
const NOTE_MAX_CHARS = 2_000

export interface DistillStart {
  readonly status: 'running'
  readonly projectKey: string
  readonly summaryPath: string
  readonly note?: string
}

export interface ToolDeps {
  readonly llm: Parameters<typeof updateMemory>[0]['llm']
  readonly sessionQuery: SessionQueryEngine
  readonly archivedSessionIds: () => readonly unknown[]
  readonly route: () => LlmRoute
}

function parseArgs(raw: unknown): { note?: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('memory_distill: arguments must be an object.')
  }
  const input = raw as Record<string, unknown>
  const unknown = Object.keys(input).filter((key) => key !== 'note')
  if (unknown.length > 0) {
    throw new Error(`memory_distill: unknown argument(s): ${unknown.join(', ')}`)
  }
  if (input.note !== undefined && typeof input.note !== 'string') {
    throw new Error('memory_distill: `note` must be a string.')
  }
  const note = typeof input.note === 'string' ? input.note.trim() : ''
  if (note.length > NOTE_MAX_CHARS) {
    throw new Error(`memory_distill: \`note\` is over ${NOTE_MAX_CHARS} characters.`)
  }
  return note === '' ? {} : { note }
}

function renderResult(value: unknown): string {
  const result = value as { projectKey?: unknown; summaryPath?: unknown }
  return `memory update started in the background (${String(result.projectKey)}); summary: ${String(result.summaryPath)}`
}

export function createDistillTool(ctx: Context, deps: ToolDeps): ToolDefinition {
  return {
    name: 'memory_distill',
    description: 'Merge changed session rollouts into this project\'s memory summary. Call it when the user asks to remember, correct or forget something, or states in passing a durable preference or working rule, passing their exact words as note; also when they ask to update memory now. It always runs in the background and returns immediately; you cannot wait for or confirm the result, so never claim the memory was saved.',
    parameters: {
      type: 'object',
      properties: {
        note: {
          type: 'string',
          description: `User request or durable preference to record, verbatim. Max ${NOTE_MAX_CHARS} characters.`,
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: renderResult(value) }],
    },
    timeoutMs: 30_000,
    async execute(raw: unknown, exec) {
      const args = parseArgs(raw)
      const header = exec.agent?.session?.header
      if (!header || header.cwd === undefined || header.origin === 'subagent' || (header.delegationDepth ?? 0) !== 0) {
        throw new Error('memory_distill requires a top-level session with a working directory.')
      }
      const store = storeFor(header.cwd)
      const signal = AbortSignal.timeout(RUN_TIMEOUT_MS)
      const run = updateMemory({
        llm: deps.llm,
        sessionQuery: deps.sessionQuery,
        archivedSessionIds: deps.archivedSessionIds(),
        cwd: header.cwd,
        route: deps.route(),
        ...(args.note === undefined ? {} : { note: args.note }),
        signal,
        logger: ctx.logger('dsh-memory'),
      })
      run.catch((err: unknown) =>
        ctx.logger('dsh-memory').warn(
          'dsh-memory background update failed: %s',
          sanitizeAndRedact(err instanceof Error ? err.message : String(err)),
        ),
      )
      const result: DistillStart = {
        status: 'running',
        projectKey: store.key,
        summaryPath: store.summaryPath,
        ...(args.note === undefined ? {} : { note: args.note }),
      }
      return result
    },
  }
}
