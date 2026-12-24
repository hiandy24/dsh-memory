import type { Context } from '@deepseek-ai/cordis';
import { registerRolloutArchiveSync } from './host/archiveRollouts.ts';
import { registerSessionListTool } from './host/listSessions.ts';
import { registerSessionTranscriptReadTool } from './host/readSession.ts';
import { registerRolloutWriter } from './host/rolloutWriter.ts';
import { registerSessionSendTool } from './host/sendSession.ts';

export const name = 'dsh-session-tools';
export const inject = ['tools', 'sessionQuery'];

export function apply(ctx: Context): void {
  ctx.effect(() => {
    const disposers: (() => void)[] = [
      registerSessionTranscriptReadTool(ctx),
      registerSessionListTool(ctx),
      registerSessionSendTool(ctx),
      registerRolloutWriter(ctx, { logger: ctx.logger('dsh-session-tools-rollout') }),
      registerRolloutArchiveSync(ctx, ctx.logger('dsh-session-tools-archive')),
    ];
    return () => {
      for (let i = disposers.length - 1; i >= 0; i--) {
        disposers[i]();
      }
    };
  }, 'dsh-session-tools: session tools');
}
