import { link, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Context, Logger } from '@deepseek-ai/cordis';
import { waitForRolloutWrite } from './rolloutWriter.ts';

export const ARCHIVED_ROLLOUT_DIR = 'rollouts-archived';

export interface ReconcileInput {
  readonly cwd: string;
  readonly archivedIds: ReadonlySet<string>;
  readonly logger: Logger;
}

export interface ReconcileResult {
  readonly archived: number;
  readonly restored: number;
  readonly failed: number;
}

const MARKER = /^<!-- session: (.+?) · cwd: (.+?) · tool calls: \d+ · exported by dsh-session-tools -->$/;

async function readHeader(path: string): Promise<{ sessionId: string; cwd: string } | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, 'r');
    const buffer = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buffer, 0, 8192, 0);
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    for (const line of text.split('\n')) {
      const match = MARKER.exec(line);
      if (match) {
        return { sessionId: match[1], cwd: match[2] };
      }
    }
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function rolloutNames(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile() && entry.name.endsWith('.md')).map((entry) => entry.name);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw error;
  }
}

async function move(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  await rename(from, to);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function reconcileRolloutArchives(input: ReconcileInput): Promise<ReconcileResult> {
  const { cwd, archivedIds, logger } = input;
  const activeDir = join(cwd, '.dsh', 'rollouts');
  const archivedDir = join(cwd, '.dsh', ARCHIVED_ROLLOUT_DIR);
  let archived = 0;
  let restored = 0;
  let failed = 0;

  let activeNames: string[];
  try {
    activeNames = await rolloutNames(activeDir);
  } catch (error) {
    logger.warn('rollout %s failed for %s: %s', 'archive', activeDir, errorMessage(error));
    failed++;
    activeNames = [];
  }
  const activeIds = new Set<string>();
  for (const name of activeNames) {
    let header: Awaited<ReturnType<typeof readHeader>>;
    try {
      header = await readHeader(join(activeDir, name));
    } catch (error) {
      logger.warn('rollout %s failed for %s: %s', 'archive', name, errorMessage(error));
      failed++;
      continue;
    }
    if (!header || header.cwd !== cwd) continue;
    if (!archivedIds.has(header.sessionId)) {
      activeIds.add(header.sessionId);
      continue;
    }
    try {
      await move(join(activeDir, name), join(archivedDir, name));
      archived++;
    } catch (error) {
      logger.warn('rollout %s failed for %s: %s', 'archive', name, errorMessage(error));
      failed++;
    }
  }
  let archivedNames: string[];
  try {
    archivedNames = await rolloutNames(archivedDir);
  } catch (error) {
    logger.warn('rollout %s failed for %s: %s', 'restore', archivedDir, errorMessage(error));
    failed++;
    archivedNames = [];
  }
  // The canonical timestamp-id name is shorter than timestamp-slug-id.
  // Prefer it as the reader does; leave any older alias safely archived.
  for (const name of archivedNames.sort((a, b) => a.length - b.length)) {
    let header: Awaited<ReturnType<typeof readHeader>>;
    try {
      header = await readHeader(join(archivedDir, name));
    } catch (error) {
      logger.warn('rollout %s failed for %s: %s', 'restore', name, errorMessage(error));
      failed++;
      continue;
    }
    if (!header || header.cwd !== cwd || archivedIds.has(header.sessionId) || activeIds.has(header.sessionId)) continue;
    // The writer may publish after any existence check. Link atomically
    // without replacement and only retire the archived name on success.
    try {
      await mkdir(activeDir, { recursive: true, mode: 0o700 });
      const source = join(archivedDir, name);
      try {
        await link(source, join(activeDir, name));
        activeIds.add(header.sessionId);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
      await unlink(source);
      restored++;
    } catch (error) {
      logger.warn('rollout %s failed for %s: %s', 'restore', name, errorMessage(error));
      failed++;
    }
  }

  if (archived > 0 || restored > 0) {
    logger.info('rollouts reconciled for %s: %d archived, %d restored', cwd, archived, restored);
  }
  return { archived, restored, failed };
}

function readArchivedIds(ctx: Context): Set<string> | undefined {
  try {
    const registry = (ctx as unknown as { get?: (name: string) => unknown }).get?.('workspaceRegistry');
    if (registry === null || registry === undefined || typeof registry !== 'object') return undefined;
    // rc4 adaptation: archivedSessionIds is a getter that may throw when the
    // registry state is uninitialized; treat any throw as unavailable.
    const ids: unknown = (registry as { archivedSessionIds?: unknown }).archivedSessionIds;
    if (!Array.isArray(ids)) return undefined;
    return new Set(ids.map((id) => String(id)));
  } catch {
    return undefined;
  }
}

interface WorkspaceSessionRequest {
  readonly sessionId?: unknown;
}

interface WorkspaceEventBus {
  on(
    event: 'workspace/session-archived' | 'workspace/session-unarchiving',
    listener: (request: WorkspaceSessionRequest) => void | Promise<void>,
  ): () => void;
}

function requestSessionId(request: WorkspaceSessionRequest | undefined): string | undefined {
  const id = request?.sessionId;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

async function cwdOfSession(ctx: Context, sessionId: string): Promise<string | undefined> {
  const records = await ctx.sessionQuery.listSessions();
  const cwd = records.find((record) => String(record.header.id) === sessionId)?.header.cwd;
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined;
}

export function registerRolloutArchiveSync(ctx: Context, logger: Logger): () => void {
  // Reload-safe serialization (see run.ts): share tails through globalThis
  // so a reloaded sync still queues behind the previous instance per cwd.
  const tailsKey = Symbol.for('@hiandy24/dsh-memory:archive-tails');
  const tails = ((globalThis as unknown as Record<symbol, Map<string, Promise<void>>>)[tailsKey] ??=
    new Map<string, Promise<void>>());
  let disposed = false;
  const reconcile = (cwd: string, overrideArchivedIds?: ReadonlySet<string>): Promise<void> => {
    const previous = tails.get(cwd) ?? Promise.resolve();
    const current = previous
      .then(async () => {
        const archivedIds = overrideArchivedIds ?? readArchivedIds(ctx);
        if (archivedIds === undefined) return;
        await reconcileRolloutArchives({ cwd, archivedIds, logger });
      })
      .catch((error: unknown) => {
        logger.warn('rollout archive sync failed for %s: %s', cwd, errorMessage(error));
      })
      .then(() => undefined);
    tails.set(cwd, current);
    void current.then(() => {
      if (tails.get(cwd) === current) tails.delete(cwd);
    });
    return current;
  };
  const reconcileAfterUnarchived = (cwd: string, sessionId: string): void => {
    void (async () => {
      // The durable archive-set update happens only after our unarchiving
      // listener returns, so a concurrent reconcile can still see the old set
      // and move the rollout back. Wait for the new state, then reconcile once
      // more to repair that window.
      for (let attempt = 0; attempt < 40; attempt++) {
        if (disposed) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (disposed) return;
        const current = readArchivedIds(ctx);
        if (current === undefined) return;
        if (!current.has(sessionId)) {
          await reconcile(cwd);
          return;
        }
      }
    })().catch((error: unknown) => {
      logger.warn('rollout unarchive verification failed for %s: %s', sessionId, errorMessage(error));
    });
  };

  void ctx.sessionQuery
    .listSessions()
    .then((records) => {
      const cwds = new Set<string>();
      for (const record of records) {
        const cwd = record.header.cwd;
        if (typeof cwd === 'string' && cwd.length > 0) {
          cwds.add(cwd);
        }
      }
      for (const cwd of cwds) {
        reconcile(cwd);
      }
    })
    .catch((error: unknown) => {
      logger.warn('rollout archive startup sync skipped: %s', String(error));
    });

  const workspaceEvents = ctx as unknown as WorkspaceEventBus;
  const onWorkspaceArchived = (request: WorkspaceSessionRequest): void => {
    const sessionId = requestSessionId(request);
    if (sessionId === undefined) return;
    void (async () => {
      try {
        const cwd = await cwdOfSession(ctx, sessionId);
        if (cwd === undefined) return;
        await waitForRolloutWrite(sessionId);
        void reconcile(cwd);
      } catch (error) {
        logger.warn('rollout archive sync failed for session %s: %s', sessionId, errorMessage(error));
      }
    })();
  };
  const onWorkspaceUnarchiving = async (request: WorkspaceSessionRequest): Promise<void> => {
    const sessionId = requestSessionId(request);
    if (sessionId === undefined) return;
    try {
      const cwd = await cwdOfSession(ctx, sessionId);
      if (cwd === undefined) return;
      const current = readArchivedIds(ctx);
      if (current === undefined) {
        logger.warn('rollout unarchive sync skipped for session %s: archive registry unavailable', sessionId);
        return;
      }
      const next = new Set(current);
      next.delete(sessionId);
      await waitForRolloutWrite(sessionId);
      await reconcile(cwd, next);
      reconcileAfterUnarchived(cwd, sessionId);
    } catch (error) {
      logger.warn('rollout unarchive sync failed for session %s: %s', sessionId, errorMessage(error));
    }
  };

  const disposeSession = ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end' && event.type !== 'session/title') return;
    const cwd = session.header.cwd;
    if (typeof cwd !== 'string' || cwd.length === 0) return;
    const sessionId = String(session.header.id);
    return Promise.resolve()
      .then(() => waitForRolloutWrite(sessionId))
      .then(() => reconcile(cwd))
      .catch((error: unknown) => {
        logger.warn('rollout archive sync failed for %s: %s', cwd, errorMessage(error));
      });
  });
  const disposeArchived = workspaceEvents.on('workspace/session-archived', onWorkspaceArchived);
  const disposeUnarchiving = workspaceEvents.on('workspace/session-unarchiving', onWorkspaceUnarchiving);
  return () => {
    disposed = true;
    disposeUnarchiving();
    disposeArchived();
    disposeSession();
  };
}
