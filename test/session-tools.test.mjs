import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerSessionListTool } from '../src/session/listSessions.ts';
import { registerSessionTranscriptReadTool } from '../src/session/readSession.ts';

const ev = (seq, type, data, extra = {}) => ({ seq, time: 1000 + seq, type, data, ...extra });
const user = (seq, text, kind = 'user') =>
  ev(seq, 'user/message', { source: { kind }, content: [{ type: 'text', text }] });
const assistant = (seq, text) =>
  ev(seq, 'assistant/message', { message: { content: [{ type: 'text', text }] } });

function makeContext({ records = [], titles = {}, snapshots = {}, listDelayMs = 0, titleDelayMs = 0 } = {}) {
  const tools = new Map();
  const state = { listCalls: 0, titleCalls: [], listCallsWithSignal: [], titleCallsWithSignal: [] };
  const delay = (ms) => ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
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
      async readSession(id) {
        const snap = snapshots[String(id)];
        if (!snap) throw new Error(`no snapshot for ${id}`);
        return {
          session: snap.session ?? { id: String(id), cwd: '/w' },
          inheritedEventCount: snap.inheritedEventCount ?? 0,
          events: snap.events,
        };
      },
      async readTitleSnapshots(ids, signal) {
        state.titleCalls.push([...ids]);
        state.titleCallsWithSignal.push(signal);
        if (titleDelayMs > 0) await delay(titleDelayMs);
        return ids.map((id) => {
          const title = titles[String(id)];
          if (title instanceof Error) return { sessionId: id, status: 'rejected', reason: title };
          return {
            sessionId: id,
            status: 'fulfilled',
            value: { session: { id: String(id) }, title: title === undefined ? undefined : { title } },
          };
        });
      },
    },
  };
  return { ctx, tools, state };
}

const exec = (agentId = 'caller-1', signal = new AbortController().signal) => ({
  signal,
  agent: { id: agentId },
});
const render = (tool, value) => tool.output.render({}, value).map((b) => b.text).join('\n');

// Transcript fixture: projected seqs (with tools) are [0,1,2,3,5,6].
function transcriptEvents() {
  return [
    user(0, '请开发一个插件的移植版，介绍 KEYWORD  SEARCH 与 READ SESSION'),
    assistant(1, '收到，我来 read session 并处理 keyword search。'),
    ev(2, 'tool/call', { callId: 'c1', name: 'read', arguments: '{"path":"README.md"}' }),
    ev(3, 'tool/result', {
      message: {
        toolCallId: 'c1',
        content: [{ type: 'text', text: '插件 README 已读取 toolonlyword' }],
        isError: false,
      },
    }),
    user(4, 'INJECTED_SHOULD_NOT_APPEAR', 'agent'),
    user(5, '然后继续这个会话的后续工作'),
    assistant(6, '完成，最终结果如上。'),
    ev(7, 'session/end-seed', {}),
  ];
}

function transcriptTool(snapshots) {
  const { ctx, tools } = makeContext({ snapshots });
  registerSessionTranscriptReadTool(ctx);
  return tools.get('session_transcript_read');
}

const record = (id, createdAt, extra = {}) => ({
  header: {
    id,
    createdAt,
    cwd: '/w',
    isSeeded: false,
    version: 4,
    ...extra.header,
  },
  live: extra.live ?? false,
  persisted: extra.persisted ?? true,
});

function listFixture() {
  const records = [
    record('b', 1000, { header: { cwd: '/other' } }),
    record('a', 3000, { live: true, header: { agentPreset: 'standard' } }),
    record('c', 2000, { header: { origin: 'subagent', delegationDepth: 1, parentSession: 'a' } }),
    record('d', 4000),
  ];
  const titles = { a: '插件改造', d: '最新会话' };
  return { records, titles };
}

function outlineEvents() {
  return [
    ev(0, 'session/end-seed', {}),
    ev(1, 'turn/start', { turn: 1 }),
    user(2, '第一个问题'),
    ev(3, 'step/start', { turn: 1, step: 1 }),
    assistant(4, '回答一'),
    ev(5, 'tool/call', { callId: 't1', name: 'read', arguments: '{}' }),
    ev(6, 'tool/result', { message: { toolCallId: 't1', content: [{ type: 'text', text: 'ok' }] } }),
    ev(7, 'step/start', { turn: 1, step: 2 }),
    assistant(8, '补充回答一'),
    ev(9, 'user/message', {
      source: { kind: 'user' },
      content: [{ type: 'text', text: '补充问题' }],
    }),
    ev(10, 'session/title', { title: '第一个会话' }),
    ev(11, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(12, 'turn/start', { turn: 2 }),
    user(13, '第二个问题'),
    ev(14, 'step/start', { turn: 2, step: 1 }),
    ev(15, 'tool/call', { callId: 't3', name: 'bash', arguments: '{}' }),
    ev(16, 'turn/end', { turn: 2, reason: { kind: 'aborted' } }),
    ev(17, 'turn/start', { turn: 3 }),
    user(18, '第三个问题'),
    ev(19, 'step/start', { turn: 3, step: 1 }),
    ev(20, 'compaction/end', { compactionId: 'cmp1', turn: 3 }),
  ];
}

test('window read keeps the existing projection and paging behavior', async () => {
  const tool = transcriptTool({ s1: { events: transcriptEvents() } });
  const value = await tool.execute({ session_id: 's1', include_tools: true }, exec());
  assert.deepEqual(value.messages.map((m) => m.seq), [0, 1, 2, 3, 5, 6]);
  const call = value.messages.find((m) => m.seq === 2);
  assert.equal(call.text, '调用 read：{"path":"README.md"}');
  const result = value.messages.find((m) => m.seq === 3);
  assert.equal(result.name, 'read');
  assert.equal(result.text, '插件 README 已读取 toolonlyword');
  assert.equal(result.callSeq, 2);
  assert.equal(result.isError, false);
  assert.ok(!render(tool, value).includes('INJECTED_SHOULD_NOT_APPEAR'));
});

test('window read defaults to excluding tool messages', async () => {
  const tool = transcriptTool({ s1: { events: transcriptEvents() } });
  const value = await tool.execute({ session_id: 's1' }, exec());
  assert.deepEqual(value.messages.map((m) => m.seq), [0, 1, 5, 6]);
});

test('keyword search matches Chinese and marks hits with context', async () => {
  const tool = transcriptTool({ s1: { events: transcriptEvents() } });
  const value = await tool.execute({ session_id: 's1', include_tools: true, query: '插件' }, exec());
  assert.equal(value.matchedCount, 2);
  assert.equal(value.scannedMessages, 6);
  assert.deepEqual(value.messages.map((m) => m.seq), [0, 1, 2, 3, 5]);
  assert.deepEqual(value.messages.filter((m) => m.matched).map((m) => m.seq), [0, 3]);
  const text = render(tool, value);
  assert.ok(text.includes('search: "插件"'));
  assert.ok(text.includes('[user #0 *]'));
});

test('keyword search is case-insensitive and whitespace-tolerant', async () => {
  const tool = transcriptTool({ s1: { events: transcriptEvents() } });
  const upper = await tool.execute({ session_id: 's1', query: 'KEYWORD SEARCH' }, exec());
  assert.ok(upper.matchedCount >= 1);
  const mixed = await tool.execute({ session_id: 's1', query: 'READ SESSION' }, exec());
  assert.ok(mixed.matchedCount >= 1);
});

test('keyword search excludes tool messages by default', async () => {
  const tool = transcriptTool({ s1: { events: transcriptEvents() } });
  const value = await tool.execute({ session_id: 's1', query: 'toolonlyword' }, exec());
  assert.equal(value.matchedCount, 0);
  assert.deepEqual(value.messages, []);
});

test('context=0 returns only the matching messages', async () => {
  const tool = transcriptTool({ s1: { events: transcriptEvents() } });
  const value = await tool.execute(
    { session_id: 's1', include_tools: true, query: '插件', context: 0 },
    exec(),
  );
  assert.deepEqual(value.messages.map((m) => m.seq), [0, 3]);
});

test('after_seq restricts the searched range', async () => {
  const tool = transcriptTool({ s1: { events: transcriptEvents() } });
  const value = await tool.execute(
    { session_id: 's1', include_tools: true, query: '插件', after_seq: 1 },
    exec(),
  );
  assert.equal(value.matchedCount, 1);
  assert.deepEqual(value.messages.map((m) => m.seq), [2, 3, 5]);
});

test('no matches returns an explicit empty result', async () => {
  const tool = transcriptTool({ s1: { events: transcriptEvents() } });
  const value = await tool.execute({ session_id: 's1', query: '不存在的词xyz' }, exec());
  assert.equal(value.matchedCount, 0);
  assert.deepEqual(value.messages, []);
  assert.ok(render(tool, value).includes('(no matches)'));
});

test('limit caps returned messages but reports the total match count', async () => {
  const tool = transcriptTool({ s1: { events: transcriptEvents() } });
  const value = await tool.execute({ session_id: 's1', query: '的', context: 0, limit: 1 }, exec());
  assert.equal(value.matchedCount, 2);
  assert.equal(value.messages.length, 1);
  assert.equal(value.truncated, true);
});

test('include_tools=false excludes tool text from search', async () => {
  const tool = transcriptTool({ s1: { events: transcriptEvents() } });
  const value = await tool.execute(
    { session_id: 's1', include_tools: false, query: 'toolonlyword' },
    exec(),
  );
  assert.equal(value.matchedCount, 0);
});

test('empty query is rejected', async () => {
  const tool = transcriptTool({ s1: { events: transcriptEvents() } });
  await assert.rejects(
    () => tool.execute({ session_id: 's1', query: '   ' }, exec()),
    /query must be a non-empty string/,
  );
});

test('session list is newest first, top-level only, with titles', async () => {
  const { records, titles } = listFixture();
  const { ctx, tools, state } = makeContext({ records, titles });
  registerSessionListTool(ctx);
  const tool = tools.get('session_list');
  const value = await tool.execute({}, exec());
  assert.equal(value.total, 3);
  assert.deepEqual(value.sessions.map((s) => s.sessionId), ['d', 'a', 'b']);
  assert.deepEqual(
    value.sessions.map((s) => s.title),
    ['最新会话', '插件改造', undefined],
  );
  assert.equal(value.titlesResolved, 2);
  assert.equal(value.titlesUnavailable, 1);
  assert.deepEqual(state.titleCalls, [['d', 'a', 'b']]);
  assert.ok(render(tool, value).startsWith('sessions: 3 total (top-level only)'));
});

test('session list can include subagents and filter by cwd', async () => {
  const { records, titles } = listFixture();
  const { ctx, tools } = makeContext({ records, titles });
  registerSessionListTool(ctx);
  const tool = tools.get('session_list');
  const all = await tool.execute({ include_subagents: true }, exec());
  assert.equal(all.total, 4);
  const filtered = await tool.execute({ cwd: '/w' }, exec());
  assert.deepEqual(filtered.sessions.map((s) => s.sessionId), ['d', 'a']);
  const both = await tool.execute({ cwd: '/w', include_subagents: true }, exec());
  assert.deepEqual(both.sessions.map((s) => s.sessionId), ['d', 'a', 'c']);
});

test('session list rejects unknown arguments alphabetically', async () => {
  const { ctx, tools, state } = makeContext({ records: [] });
  registerSessionListTool(ctx);
  const tool = tools.get('session_list');
  await assert.rejects(
    () => tool.execute({ includeSubagent: true, zzz: 1, aaa: 2 }, exec()),
    /session_list: unknown argument\(s\): aaa, includeSubagent, zzz/,
  );
  assert.equal(state.listCalls, 0);
});

test('session list forwards the signal and abort settles quickly while listing', async () => {
  const { ctx, tools, state } = makeContext({ records: [record('a', 1000)], listDelayMs: 400 });
  registerSessionListTool(ctx);
  const tool = tools.get('session_list');
  const controller = new AbortController();
  const started = Date.now();
  const pending = tool.execute({}, exec('caller-1', controller.signal));
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, /The listing was cancelled\./);
  assert.ok(Date.now() - started < 200);
  assert.equal(state.listCallsWithSignal[0], controller.signal);
});

test('session list forwards the signal and abort settles quickly while resolving titles', async () => {
  const { ctx, tools, state } = makeContext({
    records: [record('a', 1000)],
    titles: { a: 'Title' },
    titleDelayMs: 400,
  });
  registerSessionListTool(ctx);
  const tool = tools.get('session_list');
  const controller = new AbortController();
  const started = Date.now();
  const pending = tool.execute({}, exec('caller-1', controller.signal));
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, /The listing was cancelled\./);
  assert.ok(Date.now() - started < 200);
  assert.equal(state.titleCallsWithSignal[0], controller.signal);
});

test('session list paginates with offset and limit', async () => {
  const { records, titles } = listFixture();
  const { ctx, tools } = makeContext({ records, titles });
  registerSessionListTool(ctx);
  const tool = tools.get('session_list');
  const value = await tool.execute({ offset: 2, limit: 5 }, exec());
  assert.equal(value.total, 3);
  assert.deepEqual(value.sessions.map((s) => s.sessionId), ['b']);
});

test('outline mode returns turn-level index', async () => {
  const tool = transcriptTool({ s1: { events: outlineEvents() } });
  const value = await tool.execute({ session_id: 's1', mode: 'outline' }, exec());
  assert.equal(value.totalTurns, 3);
  assert.equal(value.totalSteps, 4);
  assert.equal(value.totalToolCalls, 2);
  assert.equal(value.compactionCount, 1);
  assert.equal(value.turns.length, 3);
  const [t1, t2, t3] = value.turns;
  assert.equal(t1.status, 'completed');
  assert.deepEqual([t1.startSeq, t1.endSeq], [1, 11]);
  assert.equal(t1.userText, '第一个问题');
  assert.equal(t1.userMessageCount, 2);
  assert.equal(t1.assistantText, '补充回答一');
  assert.equal(t2.status, 'aborted');
  assert.deepEqual([t2.startSeq, t2.endSeq], [12, 16]);
  assert.equal(t3.status, 'active');
  assert.deepEqual([t3.startSeq, t3.endSeq], [17, 20]);
  assert.equal(t3.hasCompaction, true);
  assert.equal(t1.hasCompaction, false);
});

test('outline mode renders correctly', async () => {
  const tool = transcriptTool({ s1: { events: outlineEvents() } });
  const value = await tool.execute({ session_id: 's1', mode: 'outline' }, exec());
  const text = render(tool, value);
  assert.ok(text.includes('(3 shown: T1..T3; 1 aborted, 1 active; inherited: 0)'));
  assert.ok(text.includes('T3 #17..20 ▶ ⊘'));
  assert.ok(text.includes('events outside turns: 1'));
  assert.ok(text.includes('compactions: 1 successful, 0 failed (0 standalone)'));
});

test('outline mode with empty session', async () => {
  const tool = transcriptTool({ s1: { events: [] } });
  const value = await tool.execute({ session_id: 's1', mode: 'outline' }, exec());
  assert.equal(value.totalTurns, 0);
  assert.ok(render(tool, value).includes('(no turns)'));
});

test('transcript exposes the returned window as pagination boundaries', async () => {
  const tool = transcriptTool({ s1: { events: transcriptEvents() } });
  const value = await tool.execute({ session_id: 's1', limit: 2 }, exec());
  assert.equal(value.fromSeq, value.messages[0].seq);
  assert.equal(value.throughSeq, value.messages[value.messages.length - 1].seq);
  assert.ok(!('nextBeforeSeq' in value));
  assert.ok(!('nextAfterSeq' in value));
});

test('empty result renders an empty window without fake seq bounds', async () => {
  const tool = transcriptTool({ s1: { events: [] } });
  const value = await tool.execute({ session_id: 's1' }, exec());
  assert.deepEqual(value.messages, []);
  const text = render(tool, value);
  assert.ok(text.includes('window: (empty)'));
  assert.ok(text.includes('(no messages)'));
});

test('context message that is itself a hit keeps its matched marker', async () => {
  const events = [assistant(0, '苹果'), assistant(1, '香蕉'), assistant(2, '葡萄')];
  const tool = transcriptTool({ s1: { events } });
  const apple = await tool.execute({ session_id: 's1', query: '苹果', context: 1 }, exec());
  assert.deepEqual(
    apple.messages.map((m) => [m.seq, m.matched]),
    [
      [0, true],
      [1, false],
    ],
  );
  const banana = await tool.execute({ session_id: 's1', query: '香蕉', context: 1 }, exec());
  assert.deepEqual(
    banana.messages.map((m) => [m.seq, m.matched]),
    [
      [0, false],
      [1, true],
      [2, false],
    ],
  );
});

test('invalid mode is rejected', async () => {
  const tool = transcriptTool({ s1: { events: [] } });
  await assert.rejects(
    () => tool.execute({ session_id: 's1', mode: 'invalid' }, exec()),
    /mode must be 'transcript' or 'outline'/,
  );
});

test('index apply registers the three session tools and dispose cleans up', async () => {
  const index = await import('../src/index.ts');
  assert.equal(index.name, 'dsh-session-tools');
  // Root entry must not hard-depend on llm/workspaceRegistry: session tools
  // stay available in profiles where memory services are absent.
  assert.deepEqual(index.inject, ['tools', 'sessionQuery']);
  const { ctx, tools } = makeContext({ records: [] });
  let cleanup;
  ctx.effect = (fn) => {
    cleanup = fn();
  };
  ctx.logger = () => ({ debug() {}, info() {}, warn() {} });
  const ons = [];
  ctx.on = () => () => ons.push('disposed');
  ctx.sessionQuery.listSessions = async () => [];
  // Deliberately no ctx.llm / workspaceRegistry on this fake: registration
  // of the session tools must not touch them.
  assert.equal(ctx.llm, undefined);
  index.apply(ctx);
  assert.deepEqual([...tools.keys()].sort(), ['session_list', 'session_send', 'session_transcript_read']);
  assert.equal(tools.get('session_list').host, 'independent');
  assert.equal(tools.get('session_transcript_read').host, 'independent');
  assert.equal(tools.get('session_send').host, 'independent');
  assert.equal(tools.get('session_send').isConcurrencySafe, undefined);
  assert.equal(tools.get('session_list').isConcurrencySafe({}), true);
  assert.equal(tools.get('session_transcript_read').isConcurrencySafe({}), true);
  cleanup();
  assert.equal(tools.size, 0);
  assert.ok(ons.length >= 2);
});
