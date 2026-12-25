import type { Context } from '@deepseek-ai/cordis'
import { registerRolloutArchiveSync } from './session/archiveRollouts.ts'
import { registerSessionListTool } from './session/listSessions.ts'
import { registerSessionTranscriptReadTool } from './session/readSession.ts'
import { registerRolloutWriter } from './session/rolloutWriter.ts'
import { registerSessionSendTool } from './session/sendSession.ts'

export const name = 'dsh-session-tools'
// Session tools intentionally depend only on tools + sessionQuery, so they
// keep working in profiles without an llm route or workspace registry.
// Memory features live in the ./memory subpath entry with its own injects.
export const inject = ['tools', 'sessionQuery']

export function apply(ctx: Context): void {
  ctx.effect(() => {
    const disposers: (() => void)[] = [
      registerSessionTranscriptReadTool(ctx),
      registerSessionListTool(ctx),
      registerSessionSendTool(ctx),
      registerRolloutWriter(ctx, { logger: ctx.logger('dsh-session-tools-rollout') }),
      registerRolloutArchiveSync(ctx, ctx.logger('dsh-session-tools-archive')),
    ]
    return () => {
      for (let i = disposers.length - 1; i >= 0; i--) {
        disposers[i]()
      }
    }
  }, 'dsh-session-tools: session tools')
}
