import type { Context } from '@deepseek-ai/cordis'
import { registerMemoryInjection } from './inject.ts'
import type { LlmRoute } from './llm.ts'
import { updateMemory } from './run.ts'
import { createDistillTool } from './tool.ts'

export const name = 'dsh-memory'
export const inject = ['tools', 'llm', 'sessionQuery', 'workspaceRegistry']

const DEFAULT_ROUTE: LlmRoute = { provider: 'deepseek-official', model: 'deepseek-flash' }
const SWEEP_TIMEOUT_MS = 300_000

function resolveRoute(raw: unknown): LlmRoute {
  if (raw === undefined || raw === null) return DEFAULT_ROUTE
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
  if (provider === '' && model === '') return DEFAULT_ROUTE
  return { provider, model }
}

export function apply(ctx: Context, config?: unknown): void {
  const route = resolveRoute(config)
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
      route,
      signal,
      logger,
    })
    if (!result.noChange) {
      logger.info('dsh-memory: background merge (%d session(s))', result.changed)
    }
    return result
  }

  ctx.effect(() => {
    const disposeInjection = registerMemoryInjection(ctx, logger, sweep)
    const disposeTool = ctx.tools.register(
      createDistillTool(ctx, {
        llm: ctx.llm,
        sessionQuery: ctx.sessionQuery,
        archivedSessionIds,
        route,
      }),
    )
    return () => {
      disposeTool()
      disposeInjection()
    }
  }, 'dsh-memory')
}
