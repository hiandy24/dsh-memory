import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderSessionFromEvents, writeRollout } from '../src/session/saveRollout.ts';
import { registerRolloutWriter } from '../src/session/rolloutWriter.ts';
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

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return true;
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

test('restoring a canonical rollout leaves the old slug alias archived across scans', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-archive-alias-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { active, archived } = await seed(cwd);
  const id = 'session-12345678-1234-1234-1234-123456789abc';
  const canonical = `20261201T010101Z-${id}.md`;
  const alias = `20261201T010101Z-old-${id}.md`;
  await writeFile(join(archived, alias), rolloutBody(id, cwd) + 'old');
  await writeFile(join(archived, canonical), rolloutBody(id, cwd) + 'new');
  const input = { cwd, archivedIds: new Set(), logger: makeLogger() };
  assert.equal((await reconcileRolloutArchives(input)).restored, 1);
  assert.equal((await reconcileRolloutArchives(input)).restored, 0);
  assert.deepEqual(await readdir(active), [canonical]);
  assert.match(await readFile(join(archived, alias), 'utf8'), /old$/);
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
  const handlers = new Map();
  const ctx = {
    get(name) {
      return name === 'workspaceRegistry' ? registry : undefined;
    },
    on(event, fn) {
      handlers.set(event, fn);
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
  listener = handlers.get('session/event');
  await listener({ header: { id: 'session-a', cwd } }, { type: 'turn/end' });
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

test('turn/end waits for the session writer tail before archiving the fresh rollout', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-archive-race-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { archived } = await seed(cwd);
  const CREATED = Date.UTC(2026, 10, 24, 7, 26, 31);
  const id = 'session-race';
  const header = { id, createdAt: CREATED, cwd, isSeeded: false, version: 4 };
  const APP = { surfaceOp: 'append' };
  const ev = (seq, type, data, extra = {}) => ({ seq, time: 1000 + seq, type, data, ...extra });
  const eventsFor = (question) => [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: question }] }, APP),
    ev(2, 'assistant/message', { message: { content: [{ type: 'text', text: 'answer' }] } }, APP),
    ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
  await writeRollout(renderSessionFromEvents(eventsFor('old-question'), header));

  const registry = { archivedSessionIds: [id] };
  const handlers = new Map();
  const ctx = {
    get(name) {
      return name === 'workspaceRegistry' ? registry : undefined;
    },
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {};
    },
    sessionQuery: {
      async listSessions() {
        return [];
      },
      async readSession() {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { session: header, inheritedEventCount: 0, events: eventsFor('new-question') };
      },
    },
  };
  const logger = makeLogger();
  // Register the archive listener first: it must still observe the writer's
  // turn/end queue entry after the synchronous event dispatch.
  registerRolloutArchiveSync(ctx, logger);
  registerRolloutWriter(ctx, { logger });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const event = ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  const pending = [];
  for (const listener of handlers.get('session/event')) {
    pending.push(listener({ header }, event));
  }
  await Promise.all(pending);

  assert.deepEqual(await readdir(join(cwd, '.dsh', 'rollouts')), []);
  const archivedFiles = await readdir(archived);
  assert.equal(archivedFiles.length, 1);
  const content = await readFile(join(archived, archivedFiles[0]), 'utf8');
  assert.match(content, /new-question/);
  assert.doesNotMatch(content, /old-question/);
});

test('workspace/session-archived moves an idle rollout and returns before the queued work', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-archive-event-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { active, archived } = await seed(cwd);
  await writeFile(join(active, 'a.md'), rolloutBody('session-a', cwd), 'utf8');
  const handlers = new Map();
  let archivedIds = [];
  const ctx = {
    get(name) {
      return name === 'workspaceRegistry' ? { get archivedSessionIds() { return archivedIds; } } : undefined;
    },
    on(event, fn) {
      handlers.set(event, fn);
      return () => {};
    },
    sessionQuery: {
      async listSessions() {
        return [{ header: { id: 'session-a', cwd }, live: false, persisted: true }];
      },
    },
  };
  const logger = makeLogger();
  const dispose = registerRolloutArchiveSync(ctx, logger);
  await new Promise((resolve) => setTimeout(resolve, 20));
  archivedIds = ['session-a'];

  const onArchived = handlers.get('workspace/session-archived');
  assert.equal(typeof onArchived, 'function');
  assert.equal(onArchived({ sessionId: 'session-a' }), undefined);
  assert.ok(await waitFor(() => existsSync(join(archived, 'a.md')) && !existsSync(join(active, 'a.md'))));
  dispose();
});

test('workspace/session-unarchiving restores with the id removed before the registry update', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-unarchive-event-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { active, archived } = await seed(cwd);
  await writeFile(join(archived, 'a.md'), rolloutBody('session-a', cwd), 'utf8');
  const handlers = new Map();
  const archivedIds = ['session-a'];
  const ctx = {
    get(name) {
      return name === 'workspaceRegistry' ? { get archivedSessionIds() { return archivedIds; } } : undefined;
    },
    on(event, fn) {
      handlers.set(event, fn);
      return () => {};
    },
    sessionQuery: {
      async listSessions() {
        return [{ header: { id: 'session-a', cwd }, live: false, persisted: true }];
      },
    },
  };
  const logger = makeLogger();
  const dispose = registerRolloutArchiveSync(ctx, logger);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const onUnarchiving = handlers.get('workspace/session-unarchiving');
  assert.equal(typeof onUnarchiving, 'function');
  await onUnarchiving({ sessionId: 'session-a' });
  // The registry still reports the id as archived here: restoration must not
  // depend on the post-update getter.
  assert.deepEqual(archivedIds, ['session-a']);
  assert.ok(existsSync(join(active, 'a.md')));
  assert.ok(!existsSync(join(archived, 'a.md')));
  dispose();
});

test('workspace/session-unarchiving failures warn but resolve so unarchive continues', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-unarchive-fail-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const handlers = new Map();
  const logger = makeLogger();
  const ctx = {
    get() {
      return { archivedSessionIds: ['session-a'] };
    },
    on(event, fn) {
      handlers.set(event, fn);
      return () => {};
    },
    sessionQuery: {
      async listSessions() {
        throw new Error('listing exploded');
      },
    },
  };
  const dispose = registerRolloutArchiveSync(ctx, logger);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const onUnarchiving = handlers.get('workspace/session-unarchiving');
  await onUnarchiving({ sessionId: 'session-a' });
  assert.ok(logger.logs.some(([level, template]) => level === 'warn' && String(template).includes('unarchive sync failed')));
  dispose();
});

test('a concurrent turn/end during unarchiving is repaired after the archive update', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-unarchive-race-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { active, archived } = await seed(cwd);
  await writeFile(join(archived, 'a.md'), rolloutBody('session-a', cwd), 'utf8');
  let archivedIds = ['session-a'];
  const handlers = new Map();
  const listing = [
    { header: { id: 'session-a', cwd }, live: false, persisted: true },
    { header: { id: 'session-b', cwd }, live: false, persisted: true },
  ];
  const ctx = {
    get(name) {
      return name === 'workspaceRegistry' ? { get archivedSessionIds() { return archivedIds; } } : undefined;
    },
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {};
    },
    sessionQuery: {
      async listSessions() {
        return listing;
      },
    },
  };
  const dispose = registerRolloutArchiveSync(ctx, makeLogger());
  await new Promise((resolve) => setTimeout(resolve, 20));

  const unarchiving = handlers.get('workspace/session-unarchiving');
  const onUnarchiving = unarchiving.at(-1);
  assert.equal(typeof onUnarchiving, 'function');
  await onUnarchiving({ sessionId: 'session-a' });
  assert.ok(existsSync(join(active, 'a.md')));

  // Host has not updated the durable archive set yet: a concurrent turn/end
  // reconcile still reads the old set and moves A back to archived.
  for (const listener of handlers.get('session/event') ?? []) {
    await listener({ header: { id: 'session-b', cwd } }, { type: 'turn/end' });
  }
  assert.ok(existsSync(join(archived, 'a.md')));
  archivedIds = [];

  // The post-unarchive verification observes the new set and repairs the file.
  assert.ok(await waitFor(() => existsSync(join(active, 'a.md')) && !existsSync(join(archived, 'a.md'))));
  dispose();
});

test('session/title wakes archive sync and moves a late title rollout to archived', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-archive-title-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { active, archived } = await seed(cwd);
  const archivedIds = ['session-a'];
  const handlers = new Map();
  const ctx = {
    get(name) {
      return name === 'workspaceRegistry' ? { get archivedSessionIds() { return archivedIds; } } : undefined;
    },
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {};
    },
    sessionQuery: {
      async listSessions() {
        return [{ header: { id: 'session-a', cwd }, live: false, persisted: true }];
      },
    },
  };
  const dispose = registerRolloutArchiveSync(ctx, makeLogger());
  await new Promise((resolve) => setTimeout(resolve, 20));

  await writeFile(join(active, 'a.md'), rolloutBody('session-a', cwd), 'utf8');
  const results = [];
  for (const listener of handlers.get('session/event') ?? []) {
    results.push(listener({ header: { id: 'session-a', cwd } }, { type: 'session/title' }));
  }
  await Promise.all(results);
  assert.ok(await waitFor(() => !existsSync(join(active, 'a.md')) && existsSync(join(archived, 'a.md'))));
  dispose();
});

test('unreadable rollout directories count as failed and warn', async (t) => {
  if (process.platform === 'win32') return;
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-archive-dir-'));
  const { active } = await seed(cwd);
  await writeFile(join(active, 'a.md'), rolloutBody('session-a', cwd), 'utf8');
  await chmod(active, 0o000);
  t.after(async () => {
    await chmod(active, 0o700).catch(() => {});
    await rm(cwd, { recursive: true, force: true });
  });
  const logger = makeLogger();
  const result = await reconcileRolloutArchives({ cwd, archivedIds: new Set(['session-a']), logger });
  assert.deepEqual(result, { archived: 0, restored: 0, failed: 1 });
  assert.ok(logger.logs.some(([level]) => level === 'warn'));
});

test('archive sync disposes the session and workspace listeners together', async () => {
  const disposed = [];
  const ctx = {
    get() {
      return undefined;
    },
    on(event) {
      return () => disposed.push(event);
    },
    sessionQuery: {
      async listSessions() {
        return [];
      },
    },
  };
  const dispose = registerRolloutArchiveSync(ctx, makeLogger());
  dispose();
  assert.deepEqual(disposed.sort(), [
    'session/event',
    'workspace/session-archived',
    'workspace/session-unarchiving',
  ]);
});
