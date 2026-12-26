import type { Context, Logger } from '@deepseek-ai/cordis';
import { renderSessionFromEvents, writeRollout } from './saveRollout.ts';

export interface RolloutWriterDependencies {
  readonly logger: Logger;
}

export function registerRolloutWriter(ctx: Context, { logger }: RolloutWriterDependencies): () => void {
  // Reload-safe serialization (see run.ts): share the tails through
  // globalThis so a reloaded writer still queues behind the previous
  // instance's in-flight write for the same session.
  const tailsKey = Symbol.for('@hiandy24/dsh-memory:rollout-writer-tails');
  const tails = ((globalThis as unknown as Record<symbol, Map<string, Promise<void>>>)[tailsKey] ??=
    new Map<string, Promise<void>>());
  return ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return;
    const header = session.header;
    if (!header.cwd || header.origin === 'subagent' || (header.delegationDepth ?? 0) !== 0) return;
    const key = String(header.id);
    const previous = tails.get(key) ?? Promise.resolve();
    const id = header.id;
    const current: Promise<void> = previous
      .then(async () => {
        const snapshot = await ctx.sessionQuery.readSession(id);
        const rendered = renderSessionFromEvents(snapshot.events, snapshot.session);
        const { path, overwritten } = await writeRollout(rendered);
        if (overwritten) {
          logger.debug('rollout refreshed for session %s at %s', id, path);
        } else {
          logger.info('rollout written for session %s at %s', id, path);
        }
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn('rollout write skipped for session %s: %s', id, message);
      });
    tails.set(key, current);
    void current.finally(() => {
      if (tails.get(key) === current) {
        tails.delete(key);
      }
    });
    return current;
  });
}
