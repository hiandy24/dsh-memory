import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { registerRolloutWriter } from '../src/session/rolloutWriter.ts';

const ev = (seq, type, data, extra = {}) => ({ seq, time: 1000 + seq, type, data, ...extra });
const APP = { surfaceOp: 'append' };

function eventsFor(question) {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: question }] }, APP),
    ev(2, 'assistant/message', { message: { content: [{ type: 'text', text: 'answer' }] } }, APP),
    ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
}

function makeWriter({ readSession }) {
  const logs = [];
  const logger = {
    debug: (...args) => logs.push(['debug', ...args]),
    info: (...args) => logs.push(['info', ...args]),
    warn: (...args) => logs.push(['warn', ...args]),
  };
  let listener;
  let listenedEvent;
  const ctx = {
    on(event, fn) {
      listenedEvent = event;
      listener = fn;
      return () => {};
    },
    sessionQuery: { readSession },
  };
  const dispose = registerRolloutWriter(ctx, { logger });
  return { listener: (...args) => listener(...args), logs, dispose, eventName: () => listenedEvent };
}

const header = (id, cwd, extra = {}) => ({
  id,
  createdAt: Date.UTC(2026, 10, 24, 7, 26, 31),
  cwd,
  isSeeded: false,
  version: 4,
  ...extra,
});
const fakeSession = (h) => ({ header: h });
const turnEnd = (seq = 9) => ev(seq, 'turn/end', { turn: 1, reason: { kind: 'completed' } });

test('turn feed uses the Session header and rejects children and cwd-less sessions before reading', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-writer-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  let reads = 0;
  const { listener, logs, eventName } = makeWriter({
    async readSession() {
      reads++;
      throw new Error('should not be called');
    },
  });
  assert.equal(eventName(), 'session/event');
  await listener(fakeSession(header('child', cwd, { delegationDepth: 1 })), turnEnd());
  await listener(fakeSession(header('sub', cwd, { origin: 'subagent' })), turnEnd());
  await listener(fakeSession(header('nocwd', undefined)), turnEnd());
  await listener(
    fakeSession(header('child', cwd, { delegationDepth: 1 })),
    ev(2, 'session/title', { title: 'child title' }),
  );
  await listener(
    fakeSession(header('sub', cwd, { origin: 'subagent' })),
    ev(2, 'session/title', { title: 'sub title' }),
  );
  await listener(
    fakeSession(header('nocwd', undefined)),
    ev(2, 'session/title', { title: 'no cwd title' }),
  );
  await listener(
    fakeSession(header('top', cwd)),
    ev(1, 'turn/start', { turn: 1 }),
  );
  assert.equal(reads, 0);
  assert.deepEqual(logs, []);
});

test('a delayed turn cannot overwrite a newer one or block another session', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-writer-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let topEvents = eventsFor('question-1');
  const readOrder = [];
  let topReads = 0;
  const topHeader = header('top', cwd);
  const otherHeader = header('other', cwd);
  const { listener, logs } = makeWriter({
    async readSession(id) {
      const key = String(id);
      readOrder.push(key);
      if (key === 'top') {
        topReads++;
        const captured = topEvents;
        if (topReads === 1) {
          await firstGate;
          return { session: topHeader, inheritedEventCount: 0, events: captured };
        }
        return { session: topHeader, inheritedEventCount: 0, events: captured };
      }
      return { session: otherHeader, inheritedEventCount: 0, events: eventsFor('other-question') };
    },
  });

  const first = listener(fakeSession(topHeader), turnEnd(3));
  // let the first read start and park on the gate
  await new Promise((resolve) => setImmediate(resolve));
  const other = listener(fakeSession(otherHeader), turnEnd(3));
  await other; // other session completes immediately
  topEvents = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'question-1' }] }, APP),
    ev(2, 'assistant/message', { message: { content: [{ type: 'text', text: 'answer' }] } }, APP),
    ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(4, 'turn/start', { turn: 2 }),
    ev(5, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'question-2' }] }, APP),
    ev(6, 'assistant/message', { message: { content: [{ type: 'text', text: 'answer2' }] } }, APP),
    ev(7, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ];
  const second = listener(fakeSession(topHeader), turnEnd(7));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(readOrder, ['top', 'other']); // second top read still queued
  releaseFirst();
  await first;
  await second;
  assert.deepEqual(readOrder, ['top', 'other', 'top']);
  const dir = join(cwd, '.dsh', 'rollouts');
  const files = await readdir(dir);
  const topFiles = files.filter((name) => name.includes('-top.md'));
  assert.equal(topFiles.length, 1);
  const content = await readFile(join(dir, topFiles[0]), 'utf8');
  assert.ok(content.includes('question-1'));
  assert.ok(content.includes('question-2'));
  assert.equal(logs.filter(([level]) => level === 'warn').length, 0);
});

test('query and filesystem failures are reported without poisoning subsequent turns', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-writer-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const plan = ['throw', 'ok', 'ok'];
  let call = 0;
  const topHeader = header('top', cwd);
  const { listener, logs } = makeWriter({
    async readSession() {
      const step = plan[call++];
      if (step === 'throw') throw new Error('read exploded');
      const question = call === 2 ? 'question-2' : 'question-3';
      return { session: topHeader, inheritedEventCount: 0, events: eventsFor(question) };
    },
  });

  await listener(fakeSession(topHeader), turnEnd()); // read throws -> warn 1
  // block .dsh with a regular file so the second write fails -> warn 2
  await writeFile(join(cwd, '.dsh'), 'block', 'utf8');
  await listener(fakeSession(topHeader), turnEnd());
  // unblock and write successfully
  await rm(join(cwd, '.dsh'));
  await listener(fakeSession(topHeader), turnEnd());

  const warns = logs.filter(([level]) => level === 'warn');
  assert.equal(warns.length, 2);
  assert.equal(warns[0][1], 'rollout write skipped for session %s: %s');
  assert.ok(warns[0].join(' ').includes('read exploded'));
  const files = await readdir(join(cwd, '.dsh', 'rollouts'));
  assert.equal(files.length, 1);
  const content = await readFile(join(cwd, '.dsh', 'rollouts', files[0]), 'utf8');
  assert.ok(content.includes('question-3'));
});

test('a queued turn/end never publishes the next in-progress turn', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-writer-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const session = header('queued', cwd);
  const events = [...eventsFor('committed'), ev(4, 'turn/start', { turn: 2 }),
    ev(5, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'pending' }] }, APP)];
  const { listener } = makeWriter({ readSession: async () => ({ session, events }) });
  await listener(fakeSession(session), turnEnd(3));
  const dir = join(cwd, '.dsh', 'rollouts');
  const text = await readFile(join(dir, (await readdir(dir))[0]), 'utf8');
  assert.match(text, /> committed/);
  assert.doesNotMatch(text, /pending/);
});

test('a title event after turn/end refreshes the rollout through the same queue', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-writer-title-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const topHeader = header('top', cwd);
  let title;
  let reads = 0;
  const { listener, logs } = makeWriter({
    async readSession() {
      reads++;
      const events = [
        ev(0, 'turn/start', { turn: 1 }),
        ev(1, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'question' }] }, APP),
        ev(2, 'assistant/message', { message: { content: [{ type: 'text', text: 'answer' }] } }, APP),
        ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
        ...(title === undefined
          ? []
          : [
            ev(4, 'compaction/end', { compactionId: 'standalone', turn: null }),
            ev(5, 'session/title-llm-request', { titleProvider: 'test' }),
            ev(6, 'session/title', { title }),
          ]),
      ];
      return { session: topHeader, inheritedEventCount: 0, events };
    },
  });
  await listener(fakeSession(topHeader), turnEnd(3));
  const dir = join(cwd, '.dsh', 'rollouts');
  const first = await readdir(dir);
  assert.equal(first.length, 1);
  assert.ok((await readFile(join(dir, first[0]), 'utf8')).startsWith('# top\n'));

  title = 'Fresh title';
  await listener(fakeSession(topHeader), ev(4, 'session/title', { title }));
  const second = await readdir(dir);
  assert.deepEqual(second, first);
  assert.ok((await readFile(join(dir, second[0]), 'utf8')).startsWith('# Fresh title\n'));
  assert.equal(reads, 2);
  assert.equal(logs.filter(([level]) => level === 'warn').length, 0);
});

test('a title event during an open turn waits for turn/end', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-writer-open-title-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const topHeader = header('open-title', cwd);
  let committed = false;
  const { listener, logs } = makeWriter({
    async readSession() {
      const events = [
        ev(0, 'turn/start', { turn: 1 }),
        ev(1, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'question' }] }, APP),
        ev(2, 'session/title', { title: 'Mid-turn title' }),
        ...(committed
          ? [
            ev(3, 'assistant/message', { message: { content: [{ type: 'text', text: 'answer' }] } }, APP),
            ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
          ]
          : []),
      ];
      return { session: topHeader, inheritedEventCount: 0, events };
    },
  });
  await listener(fakeSession(topHeader), ev(2, 'session/title', { title: 'Mid-turn title' }));
  const dir = join(cwd, '.dsh', 'rollouts');
  await assert.rejects(() => readdir(dir), /ENOENT/);

  committed = true;
  await listener(fakeSession(topHeader), turnEnd(4));
  const files = await readdir(dir);
  assert.equal(files.length, 1);
  assert.ok((await readFile(join(dir, files[0]), 'utf8')).startsWith('# Mid-turn title\n'));
  assert.equal(logs.filter(([level]) => level === 'warn').length, 0);
});
