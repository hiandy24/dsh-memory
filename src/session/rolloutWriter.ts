import type { Context, Logger } from '@deepseek-ai/cordis';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import { committedRolloutEvents, renderSessionFromEvents, writeRollout } from './saveRollout.ts';

export interface RolloutWriterDependencies {
  readonly logger: Logger;
}

const TAILS_KEY = Symbol.for('@hiandy24/dsh-memory:rollout-writer-tails');
type WriterTails = Map<string, Promise<void>>;

function sharedTails(): WriterTails {
  return ((globalThis as unknown as Record<symbol, WriterTails>)[TAILS_KEY] ??= new Map());
}

/**
 * Read the session's current rollout write queue without enqueueing work.
 * The tail lives on globalThis so a reloaded writer shares it with the
 * previous instance.
 */
export function waitForRolloutWrite(sessionId: string): Promise<void> {
  return sharedTails().get(String(sessionId)) ?? Promise.resolve();
}

/**
 * Wait until every rollout write currently queued (across all sessions) has
 * settled.  Archive reconciliation is workspace-wide, so waiting on one
 * session's tail is not sufficient: another session can publish into the
 * active directory while the sweep is moving files.  Re-snapshot the shared
 * map after each batch so writes queued while the barrier was settling are
 * included as well.
 */
export async function waitForRolloutWrites(): Promise<void> {
  const tails = sharedTails();
  for (;;) {
    const pending = [...tails.values()];
    if (pending.length === 0) return;
    await Promise.all(pending);
    // A completed tail is removed in a finally callback.  If another write
    // was queued while this batch was in flight, its newer tail remains here
    // and must be part of the barrier before returning.
    if (tails.size === 0) return;
    await Promise.resolve();
  }
}

function hasCommittedTurn(events: readonly SessionEvent[]): boolean {
  let open = false;
  let committed = false;
  for (const event of events) {
    if (event.type === 'turn/start') open = true;
    else if (event.type === 'turn/end') {
      open = false;
      committed = true;
    }
  }
  return committed && !open;
}

export function registerRolloutWriter(ctx: Context, { logger }: RolloutWriterDependencies): () => void {
  // Reload-safe serialization (see run.ts): share the tails through
  // globalThis so a reloaded writer still queues behind the previous
  // instance's in-flight write for the same session.
  const tails = sharedTails();
  const queueWrite = (session: Session, reason: 'turn-end' | 'title'): Promise<void> => {
    const header = session.header;
    const key = String(header.id);
    const previous = tails.get(key) ?? Promise.resolve();
    const id = header.id;
    const current: Promise<void> = previous
      .then(async () => {
        const snapshot = await ctx.sessionQuery.readSession(id);
        if (reason === 'title' && !hasCommittedTurn(snapshot.events)) return;
        const events = committedRolloutEvents(snapshot.events);
        if (!events.length) return;
        const rendered = renderSessionFromEvents(events, snapshot.session);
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
  };

  return ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end' && event.type !== 'session/title') return;
    const header = session.header;
    if (!header.cwd || header.origin === 'subagent' || (header.delegationDepth ?? 0) !== 0) return;
    return queueWrite(session, event.type === 'turn/end' ? 'turn-end' : 'title');
  });
}
