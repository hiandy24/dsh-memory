import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerSessionSendTool } from '../src/session/sendSession.ts';

const record = (id, extra = {}) => ({
  header: {
    id,
    createdAt: extra.createdAt ?? 1000,
    cwd: Object.prototype.hasOwnProperty.call(extra, 'cwd') ? extra.cwd : '/w',
    isSeeded: false,
    version: 4,
    ...(extra.header ?? {}),
  },
  live: extra.live ?? true,
  persisted: extra.persisted ?? true,
});

function makeSend({
  records,
  titles = {},
  controller,
  workspaceRegistry,
  listDelayMs = 0,
  titleDelayMs = 0,
  resolveDelayMs = 0,
} = {}) {
  const tools = new Map();
  const state = {
    listCalls: 0,
    listCallsWithSignal: [],
    titleCallsWithSignal: [],
    resolveCalls: [],
    steered: [],
  };
  const delay = (ms) => ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
  const defaultController = {
    async resolveAgent(id) {
      state.resolveCalls.push(id);
      if (resolveDelayMs > 0) await delay(resolveDelayMs);
      return {
        agent: {
          steer(message) {
            state.steered.push(message);
          },
        },
      };
    },
  };
  const ctx = {
    tools: {
      register(def) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    sessionQuery: {
      async listSessions(...args) {
        state.listCalls++;
        state.listCallsWithSignal.push(args[0]);
        if (listDelayMs > 0) await delay(listDelayMs);
        return records;
      },
      async readTitleSnapshots(ids, signal) {
        state.titleCallsWithSignal.push(signal);
        if (titleDelayMs > 0) await delay(titleDelayMs);
        return ids.map((id) => ({
          sessionId: id,
          status: 'fulfilled',
          value: {
            session: { id: String(id) },
            title: titles[String(id)] === undefined ? undefined : { title: titles[String(id)] },
          },
        }));
      },
    },
    get(name) {
      if (name === 'sessionController') return controller === undefined ? defaultController : controller;
      if (name === 'workspaceRegistry') return workspaceRegistry;
      return undefined;
    },
  };
  registerSessionSendTool(ctx);
  return { tool: tools.get('session_send'), state };
}

const exec = (agentId = 'caller-1') => ({
  signal: new AbortController().signal,
  agent: { id: agentId },
});

function baseRecords() {
  return [
    record('caller-1', { createdAt: 1000 }),
    record('target-1', { createdAt: 2000 }),
    record('target-2', { createdAt: 3000 }),
  ];
}

const acceptCases = [
  ['session_id with title omitted', { session_id: 'target-1', message: 'hi' }],
  ['session_id with empty title', { session_id: 'target-1', title: '', message: 'hi' }],
  ['session_id with blank title', { session_id: 'target-1', title: '   ', message: 'hi' }],
  ['blank session_id with title', { session_id: '  ', title: 'Target Title', message: 'hi' }],
];

for (const [name, args] of acceptCases) {
  test(`accept: ${name}`, async () => {
    const { tool, state } = makeSend({
      records: baseRecords(),
      titles: { 'target-1': 'Target Title' },
    });
    const value = await tool.execute(args, exec());
    assert.equal(value.accepted, true);
    assert.equal(value.sessionId, 'target-1');
    assert.equal(value.mode, 'steer');
    assert.equal(typeof value.messageId, 'string');
    assert.ok(value.messageId.length > 0);
    assert.equal(state.steered.length, 1);
    assert.equal(state.steered[0].source.senderSessionId, 'caller-1');
    assert.equal(state.steered[0].source.kind, 'agent-message');
    assert.equal(state.steered[0].content[0].text, 'Session caller-1 sent a message: hi');
    const rendered = tool.output.render({}, value).map((b) => b.text).join('\n');
    assert.ok(rendered.includes('steered a message to session target-1'));
  });
}

test('reject: both session_id and title non-blank, before any session access', async () => {
  const { tool, state } = makeSend({ records: baseRecords() });
  await assert.rejects(
    () => tool.execute({ session_id: 'target-1', title: 'T', message: 'hi' }, exec()),
    /Both .*Choose only one/,
  );
  assert.equal(state.listCalls, 0);
  assert.equal(state.steered.length, 0);
});

test('reject: both targets blank', async () => {
  const { tool, state } = makeSend({ records: baseRecords() });
  await assert.rejects(
    () => tool.execute({ session_id: ' ', title: '', message: 'hi' }, exec()),
    /Provide a non-blank session_id or title/,
  );
  assert.equal(state.listCalls, 0);
  assert.equal(state.steered.length, 0);
});

test('reject: non-string title', async () => {
  const { tool, state } = makeSend({ records: baseRecords() });
  await assert.rejects(
    () => tool.execute({ title: 1, message: 'hi' }, exec()),
    /title must be a string/,
  );
  assert.equal(state.listCalls, 0);
  assert.equal(state.steered.length, 0);
});

test('reject: cannot message the caller session itself', async () => {
  const { tool, state } = makeSend({ records: baseRecords() });
  await assert.rejects(
    () => tool.execute({ session_id: 'caller-1', message: 'hi' }, exec()),
    /cannot message the caller session itself/,
  );
  assert.equal(state.steered.length, 0);
});

test('reject: nonexistent, cross-workspace, and subagent targets', async () => {
  const records = [
    record('caller-1'),
    record('other-ws', { cwd: '/elsewhere' }),
    record('child-1', { header: { origin: 'subagent', delegationDepth: 1, parentSession: 'caller-1' } }),
    record('other-nowd', { cwd: undefined }),
  ];
  const { tool, state } = makeSend({ records });
  await assert.rejects(
    () => tool.execute({ session_id: 'missing', message: 'hi' }, exec()),
    /session "missing" does not exist\./,
  );
  await assert.rejects(
    () => tool.execute({ session_id: 'other-ws', message: 'hi' }, exec()),
    /belongs to another workspace \(\/elsewhere\); cross-workspace sends are refused\./,
  );
  await assert.rejects(
    () => tool.execute({ session_id: 'child-1', message: 'hi' }, exec()),
    /is a subagent child session; only top-level sessions accept messages\./,
  );
  assert.equal(state.steered.length, 0);
});

test('reject: caller without cwd and caller session missing from records', async () => {
  const { tool } = makeSend({
    records: [record('caller-1', { cwd: undefined }), record('target-1')],
  });
  await assert.rejects(
    () => tool.execute({ session_id: 'target-1', message: 'hi' }, exec()),
    /caller session has no working directory/,
  );
  const orphan = makeSend({ records: [record('target-1')] });
  await assert.rejects(
    () => orphan.tool.execute({ session_id: 'target-1', message: 'hi' }, exec('ghost')),
    /caller session has no working directory/,
  );
});

test('reject: no sessionController service', async () => {
  const { tool, state } = makeSend({ records: baseRecords(), controller: null });
  await assert.rejects(
    () => tool.execute({ session_id: 'target-1', message: 'hi' }, exec()),
    /provides no sessionController service/,
  );
  assert.equal(state.steered.length, 0);
});

test('reject: resolveAgent failure describes the error', async () => {
  const byError = makeSend({
    records: baseRecords(),
    controller: { async resolveAgent() { return { error: new Error('boom') }; } },
  });
  await assert.rejects(
    () => byError.tool.execute({ session_id: 'target-1', message: 'hi' }, exec()),
    /cannot resume session "target-1": boom/,
  );
  const byMessage = makeSend({
    records: baseRecords(),
    controller: { async resolveAgent() { return { error: { message: 'objbad' } }; } },
  });
  await assert.rejects(
    () => byMessage.tool.execute({ session_id: 'target-1', message: 'hi' }, exec()),
    /cannot resume session "target-1": objbad/,
  );
});

test('title addressing: exact, case-insensitive fallback, no match, ambiguous', async () => {
  const records = [
    record('caller-1', { createdAt: 1000 }),
    record('t-a', { createdAt: 2000 }),
    record('t-b', { createdAt: 3000 }),
    record('t-c', { createdAt: 4000 }),
  ];
  const titles = { 't-a': 'Dup', 't-b': 'Dup', 't-c': 'Target Title' };

  const ci = makeSend({ records, titles });
  const ciValue = await ci.tool.execute({ title: 'target title', message: 'hi' }, exec());
  assert.equal(ciValue.sessionId, 't-c');

  const none = makeSend({ records, titles });
  await assert.rejects(
    () => none.tool.execute({ title: 'Nope', message: 'hi' }, exec()),
    /no top-level session in \/w is titled "Nope"\./,
  );
  assert.equal(none.state.steered.length, 0);

  const amb = makeSend({ records, titles });
  await assert.rejects(
    () => amb.tool.execute({ title: 'Dup', message: 'hi' }, exec()),
    (err) => {
      assert.match(err.message, /title "Dup" matches 2 sessions; send by session_id instead:/);
      assert.ok(err.message.includes('t-a ("Dup")'));
      assert.ok(err.message.includes('t-b ("Dup")'));
      return true;
    },
  );
  assert.equal(amb.state.steered.length, 0);
});

test('title addressing refuses more than 100 candidates', async () => {
  const records = [record('caller-1', { createdAt: 0 })];
  for (let i = 0; i < 100; i++) {
    records.push(record(`t-${i}`, { createdAt: 1000 + i }));
  }
  const { tool, state } = makeSend({ records, titles: {} });
  await assert.rejects(
    () => tool.execute({ title: 'anything', message: 'hi' }, exec()),
    /this workspace has 101 top-level sessions; title addressing is limited to 100/,
  );
  assert.equal(state.steered.length, 0);
});

test('reject: no live caller agent and blank message', async () => {
  const { tool, state } = makeSend({ records: baseRecords() });
  await assert.rejects(
    () => tool.execute({ session_id: 'target-1', message: 'hi' }, { signal: new AbortController().signal }),
    /requires a live caller Agent/,
  );
  await assert.rejects(
    () => tool.execute({ session_id: 'target-1', message: '   ' }, exec()),
    /message must be a non-empty string/,
  );
  assert.equal(state.steered.length, 0);
});

test('reject: archived target before resolveAgent', async () => {
  let resolved = 0;
  let steered = 0;
  const controller = {
    async resolveAgent() {
      resolved++;
      return { agent: { steer() { steered++; } } };
    },
  };
  const { tool, state } = makeSend({
    records: baseRecords(),
    controller,
    workspaceRegistry: { archivedSessionIds: ['target-1'] },
  });
  await assert.rejects(
    () => tool.execute({ session_id: 'target-1', message: 'hi' }, exec()),
    /session "target-1" is archived; unarchive it before sending a message/,
  );
  assert.equal(resolved, 0);
  assert.equal(steered, 0);
  assert.equal(state.listCalls, 1);
});

test('reject: target becomes archived while resolveAgent is pending', async () => {
  const archived = [];
  let steered = 0;
  const controller = {
    async resolveAgent() {
      archived.push('target-1');
      return { agent: { steer() { steered++; } } };
    },
  };
  const { tool } = makeSend({
    records: baseRecords(),
    controller,
    workspaceRegistry: { archivedSessionIds: archived },
  });
  await assert.rejects(
    () => tool.execute({ session_id: 'target-1', message: 'hi' }, exec()),
    /session "target-1" is archived; unarchive it before sending a message/,
  );
  assert.deepEqual(archived, ['target-1']);
  assert.equal(steered, 0);
});

test('workspaceRegistry service is optional for sending', async () => {
  const { tool, state } = makeSend({ records: baseRecords() });
  const value = await tool.execute({ session_id: 'target-1', message: 'hi' }, exec());
  assert.equal(value.accepted, true);
  assert.equal(state.steered.length, 1);
});

test('a throwing workspaceRegistry getter does not block sending', async () => {
  const records = baseRecords();
  const tools = new Map();
  const steered = [];
  const ctx = {
    tools: {
      register(def) {
        tools.set(def.name, def);
        return () => {};
      },
    },
    sessionQuery: {
      async listSessions() {
        return records;
      },
      async readTitleSnapshots() {
        return [];
      },
    },
    get(name) {
      if (name === 'workspaceRegistry') {
        return {
          get archivedSessionIds() {
            throw new Error('workspace registry is not started yet');
          },
        };
      }
      if (name === 'sessionController') {
        return {
          async resolveAgent() {
            return { agent: { steer(message) { steered.push(message); } } };
          },
        };
      }
      return undefined;
    },
  };
  registerSessionSendTool(ctx);
  const tool = tools.get('session_send');
  const value = await tool.execute({ session_id: 'target-1', message: 'hi' }, exec());
  assert.equal(value.accepted, true);
  assert.equal(steered.length, 1);
});

test('reject: unknown arguments are listed alphabetically', async () => {
  const { tool, state } = makeSend({ records: baseRecords() });
  await assert.rejects(
    () => tool.execute({ session_id: 'target-1', message: 'hi', zeta: 1, alpha: 2 }, exec()),
    /session_send: unknown argument\(s\): alpha, zeta/,
  );
  assert.equal(state.listCalls, 0);
  assert.equal(state.steered.length, 0);
});

test('definition is host-independent and exclusive', () => {
  const { tool } = makeSend({ records: [] });
  assert.equal(tool.host, 'independent');
  assert.equal(tool.isConcurrencySafe, undefined);
});

test('abort settles quickly while listSessions is pending and forwards the signal', async () => {
  const { tool, state } = makeSend({ records: baseRecords(), listDelayMs: 400 });
  const controller = new AbortController();
  const started = Date.now();
  const pending = tool.execute(
    { session_id: 'target-1', message: 'hi' },
    { signal: controller.signal, agent: { id: 'caller-1' } },
  );
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, /The send was cancelled\./);
  assert.ok(Date.now() - started < 200);
  assert.equal(state.listCallsWithSignal[0], controller.signal);
  assert.equal(state.steered.length, 0);
});

test('abort settles quickly while title resolution is pending and forwards the signal', async () => {
  const { tool, state } = makeSend({
    records: baseRecords(),
    titles: { 'target-1': 'Target Title' },
    titleDelayMs: 400,
  });
  const controller = new AbortController();
  const started = Date.now();
  const pending = tool.execute(
    { title: 'Target Title', message: 'hi' },
    { signal: controller.signal, agent: { id: 'caller-1' } },
  );
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, /The send was cancelled\./);
  assert.ok(Date.now() - started < 200);
  assert.equal(state.titleCallsWithSignal[0], controller.signal);
  assert.equal(state.steered.length, 0);
});

test('abort settles quickly while resolveAgent is pending', async () => {
  const { tool, state } = makeSend({ records: baseRecords(), resolveDelayMs: 400 });
  const controller = new AbortController();
  const started = Date.now();
  const pending = tool.execute(
    { session_id: 'target-1', message: 'hi' },
    { signal: controller.signal, agent: { id: 'caller-1' } },
  );
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, /The send was cancelled\./);
  assert.ok(Date.now() - started < 200);
  assert.equal(state.steered.length, 0);
});
