import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { reconcileRolloutArchives } from '../src/session/archiveRollouts.ts';
import { renderSessionFromEvents, writeRollout } from '../src/session/saveRollout.ts';

test('restore cannot replace an active rollout published while preparing its directory', async (t) => {
  const cwd = await fs.mkdtemp(join(tmpdir(), 'dsh-restore-race-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const header = { cwd, id: 'session-a', createdAt: 1 };
  const save = (title) => writeRollout(renderSessionFromEvents([
    { type: 'session/title', data: { title } },
  ], header));
  const reconcile = (ids) => reconcileRolloutArchives({ cwd, archivedIds: new Set(ids), logger: console });
  const { path } = await save('old');
  await reconcile([header.id]);

  // Pause restore at its last directory preparation, then let the real writer win.
  const mkdir = fs.mkdir;
  fs.mkdir = async (...args) => {
    const result = await mkdir(...args);
    if (args[0] === join(cwd, '.dsh', 'rollouts')) {
      fs.mkdir = mkdir;
      syncBuiltinESMExports();
      await save('new');
    }
    return result;
  };
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await reconcile([]), { archived: 0, restored: 0, failed: 0 });
  } finally {
    fs.mkdir = mkdir;
    syncBuiltinESMExports();
  }
  assert.match(await fs.readFile(path, 'utf8'), /^# new\n/);
  const archived = join(cwd, '.dsh', 'rollouts-archived', basename(path));
  assert.match(await fs.readFile(archived, 'utf8'), /^# old\n/);
});
