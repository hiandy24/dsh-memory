import { existsSync } from 'node:fs';
import { mkdir, open, readdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Context, Logger } from '@deepseek-ai/cordis';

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
  } catch {
    return [];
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

  for (const name of await rolloutNames(activeDir)) {
    let header: Awaited<ReturnType<typeof readHeader>>;
    try {
      header = await readHeader(join(activeDir, name));
    } catch (error) {
      logger.warn('rollout %s failed for %s: %s', 'archive', name, errorMessage(error));
      failed++;
      continue;
    }
    if (!header || header.cwd !== cwd || !archivedIds.has(header.sessionId)) continue;
    try {
      await move(join(activeDir, name), join(archivedDir, name));
      archived++;
    } catch (error) {
      logger.warn('rollout %s failed for %s: %s', 'archive', name, errorMessage(error));
      failed++;
    }
  }
  for (const name of await rolloutNames(archivedDir)) {
    let header: Awaited<ReturnType<typeof readHeader>>;
    try {
      header = await readHeader(join(archivedDir, name));
    } catch (error) {
      logger.warn('rollout %s failed for %s: %s', 'restore', name, errorMessage(error));
      failed++;
      continue;
    }
    if (!header || header.cwd !== cwd || archivedIds.has(header.sessionId)) continue;
    // A same-name file already in the active dir is newer (the writer
    // rewrote it while archived); never overwrite it with the old copy.
    if (existsSync(join(activeDir, name))) continue;
    try {
      await move(join(archivedDir, name), join(activeDir, name));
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

export function registerRolloutArchiveSync(ctx: Context, logger: Logger): () => void {
  // Reload-safe serialization (see run.ts): share tails through globalThis
  // so a reloaded sync still queues behind the previous instance per cwd.
  const tailsKey = Symbol.for('@hiandy24/dsh-memory:archive-tails');
  const tails = ((globalThis as unknown as Record<symbol, Map<string, Promise<void>>>)[tailsKey] ??=
    new Map<string, Promise<void>>());
  const reconcile = (cwd: string): void => {
    const previous = tails.get(cwd) ?? Promise.resolve();
    const current = previous
      .then(async () => {
        const archivedIds = readArchivedIds(ctx);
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

  return ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return;
    const cwd = session.header.cwd;
    if (typeof cwd === 'string' && cwd.length > 0) {
      reconcile(cwd);
    }
  });
}
