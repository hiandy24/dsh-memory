import type { Context } from '@deepseek-ai/cordis'
import { registerMemoryInjection } from './memory/inject.ts'
import type { LlmRoute } from './memory/llm.ts'
import { updateMemory } from './memory/run.ts'
import { createDistillTool } from './memory/tool.ts'
import { registerRolloutArchiveSync } from './session/archiveRollouts.ts'
import { registerSessionListTool } from './session/listSessions.ts'
import { registerSessionTranscriptReadTool } from './session/readSession.ts'
import { registerRolloutWriter } from './session/rolloutWriter.ts'
import { registerSessionSendTool } from './session/sendSession.ts'

export const name = 'dsh-memory'
export const inject = ['tools', 'llm', 'sessionQuery', 'workspaceRegistry']

const SWEEP_TIMEOUT_MS = 300_000

// No explicit route configured: follow the agent default model at call time
// (read fresh each time, since the default selection is volatile config).
// An explicit {provider, model} pair in this plugin's config overrides it.
function resolveRoute(raw: unknown): LlmRoute | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('dsh-memory: config must be an object.')
  }
  const record = raw as Record<string, unknown>
  const unknown = Object.keys(record).filter((key) => key !== 'provider' && key !== 'model')
  if (unknown.length > 0) {
    throw new Error(`dsh-memory: unknown config key(s): ${unknown.join(', ')}`)
  }
  const provider = typeof record.provider === 'string' ? record.provider.trim() : ''
  const model = typeof record.model === 'string' ? record.model.trim() : ''
  if ((provider === '') !== (model === '')) {
    throw new Error('dsh-memory: config `provider` and `model` must be supplied together.')
  }
  if (provider === '' && model === '') return undefined
  return { provider, model }
}

function currentDefaultRoute(ctx: Context): LlmRoute {
  const holder = ctx as unknown as { get?: (serviceName: string) => unknown }
  const service = holder.get?.('agentDefaultModel') as
    | { currentSelection?: () => { provider?: unknown; model?: unknown } }
    | undefined
  let selection: { provider?: unknown; model?: unknown } | undefined
  try {
    selection = service?.currentSelection?.()
  } catch {
    selection = undefined
  }
  const provider = typeof selection?.provider === 'string' ? selection.provider.trim() : ''
  const model = typeof selection?.model === 'string' ? selection.model.trim() : ''
  if (provider === '' || model === '') {
    throw new Error('dsh-memory: no default model route available; configure the agent default model or set this plugin\'s provider/model.')
  }
  // Provider/model only: the default selection's reasoning effort is not
  // carried into background merges (provider default applies).
  return { provider, model }
}

export function apply(ctx: Context, config?: unknown): void {
  const configuredRoute = resolveRoute(config)
  const route = (): LlmRoute => configuredRoute ?? currentDefaultRoute(ctx)
  const logger = ctx.logger('dsh-memory')

  const archivedSessionIds = (): readonly unknown[] => {
    try {
      const holder = ctx as unknown as {
        get?: (serviceName: string, strict?: boolean) => unknown
        reflect?: { get?: (serviceName: string, strict?: boolean) => unknown }
      }
      const registry = (holder.get?.('workspaceRegistry') ?? holder.reflect?.get?.('workspaceRegistry', false)) as
        | { archivedSessionIds?: unknown }
        | undefined
      const ids = registry?.archivedSessionIds
      if (!Array.isArray(ids)) {
        throw new Error('dsh-memory: archive registry unavailable; no sessions consumed.')
      }
      return ids
    } catch {
      // rc4 adaptation: archivedSessionIds is a getter that may throw
      // (requireState) when the registry is uninitialized; preserve the
      // spec's fail-closed message either way.
      throw new Error('dsh-memory: archive registry unavailable; no sessions consumed.')
    }
  }

  const sweep = async (cwd: string): Promise<unknown> => {
    const signal = AbortSignal.timeout(SWEEP_TIMEOUT_MS)
    const result = await updateMemory({
      llm: ctx.llm,
      sessionQuery: ctx.sessionQuery,
      archivedSessionIds: archivedSessionIds(),
      cwd,
      route: route(),
      signal,
      logger,
    })
    if (!result.noChange) {
      logger.info('dsh-memory: background merge (%d session(s))', result.changed)
    }
    return result
  }

  ctx.effect(() => {
    const disposers: (() => void)[] = [
      registerSessionTranscriptReadTool(ctx),
      registerSessionListTool(ctx),
      registerSessionSendTool(ctx),
      registerRolloutWriter(ctx, { logger: ctx.logger('dsh-session-tools-rollout') }),
      registerRolloutArchiveSync(ctx, ctx.logger('dsh-session-tools-archive')),
      registerMemoryInjection(ctx, logger, sweep),
      ctx.tools.register(
        createDistillTool(ctx, {
          llm: ctx.llm,
          sessionQuery: ctx.sessionQuery,
          archivedSessionIds,
          route,
        }),
      ),
    ]
    return () => {
      for (let i = disposers.length - 1; i >= 0; i--) {
        disposers[i]()
      }
    }
  }, 'dsh-memory')
}
