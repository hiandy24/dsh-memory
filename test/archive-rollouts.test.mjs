import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  ARCHIVED_ROLLOUT_DIR,
  reconcileRolloutArchives,
  registerRolloutArchiveSync,
} from '../src/session/archiveRollouts.ts';

const marker = (id, cwd) =>
  `<!-- session: ${id} · cwd: ${cwd} · tool calls: 0 · exported by dsh-session-tools -->`;
const rolloutBody = (id, cwd) => `# T\n\n${marker(id, cwd)}\n\nbody\n`;

function makeLogger() {
  const logs = [];
  return {
    logs,
    debug: (...args) => logs.push(['debug', ...args]),
    info: (...args) => logs.push(['info', ...args]),
    warn: (...args) => logs.push(['warn', ...args]),
  };
}

async function seed(cwd) {
  const active = join(cwd, '.dsh', 'rollouts');
  const archived = join(cwd, '.dsh', ARCHIVED_ROLLOUT_DIR);
  await mkdir(active, { recursive: true });
  await mkdir(archived, { recursive: true });
  return { active, archived };
}

test('rollouts follow the archive set and nothing is deleted', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-archive-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { active, archived } = await seed(cwd);
  await writeFile(join(active, 'a.md'), rolloutBody('session-a', cwd), 'utf8');
  await writeFile(join(active, 'b.md'), rolloutBody('session-b', cwd), 'utf8');
  await writeFile(join(active, 'd.md'), rolloutBody('session-d', '/elsewhere'), 'utf8');
  await writeFile(join(archived, 'c.md'), rolloutBody('session-c', cwd), 'utf8');

  const logger = makeLogger();
  const ids = new Set(['session-a', 'session-d']);
  const result = await reconcileRolloutArchives({ cwd, archivedIds: ids, logger });
  assert.deepEqual(result, { archived: 1, restored: 1, failed: 0 });
  assert.ok(existsSync(join(archived, 'a.md')));
  assert.ok(existsSync(join(active, 'b.md')));
  assert.ok(existsSync(join(active, 'd.md'))); // external cwd marker: untouched
  assert.ok(existsSync(join(active, 'c.md')));

  const again = await reconcileRolloutArchives({ cwd, archivedIds: ids, logger });
  assert.deepEqual(again, { archived: 0, restored: 0, failed: 0 });
});

test('an empty archive set restores every rollout', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-archive-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { active, archived } = await seed(cwd);
  await writeFile(join(archived, 'x.md'), rolloutBody('session-x', cwd), 'utf8');
  await writeFile(join(archived, 'y.md'), rolloutBody('session-y', cwd), 'utf8');
  const logger = makeLogger();
  const result = await reconcileRolloutArchives({ cwd, archivedIds: new Set(), logger });
  assert.deepEqual(result, { archived: 0, restored: 2, failed: 0 });
  assert.ok(existsSync(join(active, 'x.md')));
  assert.ok(existsSync(join(active, 'y.md')));
});

test('files without a valid header are left alone', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-archive-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { active, archived } = await seed(cwd);
  await writeFile(join(active, 'hand.md'), '# hello\n\nno marker here\n', 'utf8');
  await writeFile(join(active, 'empty.md'), '', 'utf8');
  await writeFile(join(archived, 'hand2.md'), 'plain text\n', 'utf8');
  const logger = makeLogger();
  const result = await reconcileRolloutArchives({
    cwd,
    archivedIds: new Set(['session-a']),
    logger,
  });
  assert.deepEqual(result, { archived: 0, restored: 0, failed: 0 });
  assert.equal(await readFile(join(active, 'hand.md'), 'utf8'), '# hello\n\nno marker here\n');
  assert.ok(existsSync(join(archived, 'hand2.md')));
});

test('a throwing workspaceRegistry getter is treated as unavailable (rc4)', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-archive-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { active, archived } = await seed(cwd);
  await writeFile(join(active, 'a.md'), rolloutBody('session-a', cwd), 'utf8');
  const logger = makeLogger();
  const registry = {};
  Object.defineProperty(registry, 'archivedSessionIds', {
    get() {
      throw new Error('registry state not initialized');
    },
  });
  let listener;
  const ctx = {
    get(name) {
      return name === 'workspaceRegistry' ? registry : undefined;
    },
    on(event, fn) {
      assert.equal(event, 'session/event');
      listener = fn;
      return () => {};
    },
    sessionQuery: {
      async listSessions() {
        return [{ header: { id: 'session-a', cwd }, live: false, persisted: true }];
      },
    },
  };
  const dispose = registerRolloutArchiveSync(ctx, logger);
  // startup reconcile runs on a microtask chain; give it time to (not) move anything
  await new Promise((resolve) => setTimeout(resolve, 20));
  listener({ header: { id: 'session-a', cwd } }, { type: 'turn/end' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(existsSync(join(active, 'a.md')));
  assert.ok(!existsSync(join(archived, 'a.md')));
  dispose();
});

test('restore never overwrites a newer same-name rollout in the active dir', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-archive-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { active, archived } = await seed(cwd);
  const name = 's.md';
  await writeFile(join(archived, name), rolloutBody('session-a', cwd).replace('body', 'old archived body'), 'utf8');
  await writeFile(join(active, name), rolloutBody('session-a', cwd).replace('body', 'new active body'), 'utf8');
  const result = await reconcileRolloutArchives({ cwd, archivedIds: new Set(), logger: makeLogger() });
  assert.deepEqual(result, { archived: 0, restored: 0, failed: 0 });
  assert.match(await readFile(join(active, name), 'utf8'), /new active body/);
  assert.match(await readFile(join(archived, name), 'utf8'), /old archived body/);
});

test('unreadable rollout headers count as failed instead of being silently skipped', async (t) => {
  if (process.platform === 'win32') return;
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-archive-'));
  const { active } = await seed(cwd);
  const file = join(active, 'locked.md');
  await writeFile(file, rolloutBody('session-a', cwd), 'utf8');
  await chmod(file, 0o000);
  t.after(async () => {
    await chmod(file, 0o600).catch(() => {});
    await rm(cwd, { recursive: true, force: true });
  });
  const logger = makeLogger();
  const result = await reconcileRolloutArchives({ cwd, archivedIds: new Set(['session-a']), logger });
  assert.deepEqual(result, { archived: 0, restored: 0, failed: 1 });
  assert.ok(existsSync(file), 'unreadable file is left in place');
  assert.ok(logger.logs.some(([level]) => level === 'warn'));
});
