import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerSessionTranscriptReadTool } from '../src/session/readSession.ts';

const ev = (seq, type, data, extra = {}) => ({ seq, time: 1000 + seq, type, data, ...extra });
const user = (seq, text, kind = 'user') =>
  ev(seq, 'user/message', { source: { kind }, content: [{ type: 'text', text }] });
const assistant = (seq, text) =>
  ev(seq, 'assistant/message', { message: { content: [{ type: 'text', text }] } });
const exec = (agentId) => ({
  signal: new AbortController().signal,
  agent: agentId === undefined ? undefined : { id: agentId },
});
const render = (tool, value) => tool.output.render({}, value).map((b) => b.text).join('\n');

function transcriptTool(snapshots) {
  const tools = new Map();
  const ctx = {
    tools: {
      register(def) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    sessionQuery: {
      async readSession(id) {
        const snap = snapshots[String(id)];
        if (!snap) throw new Error(`no snapshot for ${id}`);
        return {
          session: snap.session ?? { id: String(id), cwd: '/w' },
          inheritedEventCount: snap.inheritedEventCount ?? 0,
          events: snap.events,
        };
      },
    },
  };
  registerSessionTranscriptReadTool(ctx);
  return tools.get('session_transcript_read');
}

const turn = (turnNo, startSeq, closeKind) => [
  ev(startSeq, 'turn/start', { turn: turnNo }),
  user(startSeq + 1, `问题${turnNo}`),
  assistant(startSeq + 2, `回答${turnNo}`),
  ev(startSeq + 3, 'turn/end', { turn: turnNo, reason: { kind: closeKind } }),
];

test("current reads the calling agent session and requires an agent otherwise", async () => {
  const tool = transcriptTool({ 'caller-9': { events: [user(0, '你好')] } });
  const value = await tool.execute({ session_id: 'current' }, exec('caller-9'));
  assert.equal(value.sessionId, 'caller-9');
  assert.deepEqual(value.messages.map((m) => m.seq), [0]);
  await assert.rejects(
    () => tool.execute({ session_id: 'current' }, exec(undefined)),
    /provide an explicit session_id/,
  );
});

test('outline accepts accidental blank placeholders and rejects the rest', async () => {
  const tool = transcriptTool({ s1: { events: turn(1, 0, 'completed') } });
  const minimal = await tool.execute({ session_id: 's1', mode: 'outline' }, exec('c'));
  const padded = await tool.execute(
    {
      session_id: 's1',
      mode: 'outline',
      query: '   ',
      context: 0,
      after_seq: 0,
      before_seq: 0,
      include_tools: false,
    },
    exec('c'),
  );
  assert.deepEqual(padded, minimal);
  await assert.rejects(
    () => tool.execute({ session_id: 's1', mode: 'outline', after_seq: 1000000 }, exec('c')),
    /after_seq is only supported in transcript mode/,
  );
  await assert.rejects(
    () => tool.execute({ session_id: 's1', mode: 'outline', before_seq: 1000000 }, exec('c')),
    /before_seq is only supported in transcript mode/,
  );
});

test('invalid transcript cursors are rejected instead of silently changing range', async () => {
  const tool = transcriptTool({ s1: { events: [] } });
  await assert.rejects(
    () => tool.execute({ session_id: 's1', after_seq: 0, before_seq: 0 }, exec('c')),
    /after_seq must be less than before_seq.*omit both cursor fields/,
  );
  await assert.rejects(
    () => tool.execute({ session_id: 's1', after_seq: 5, before_seq: 5 }, exec('c')),
    /after_seq must be less than before_seq/,
  );
  await assert.rejects(
    () => tool.execute({ session_id: 's1', after_seq: -1 }, exec('c')),
    /after_seq must be a non-negative safe integer/,
  );
});

test('outline preserves every turn end reason plus a tail active turn', async () => {
  const kinds = ['completed', 'aborted', 'error', 'blocked', 'max-tokens', 'interrupted', 'forked'];
  const events = [];
  kinds.forEach((kind, i) => events.push(...turn(i + 1, i * 4, kind)));
  events.push(ev(28, 'turn/start', { turn: 8 }), user(29, '未完成的问题'));
  const tool = transcriptTool({ s1: { events } });
  const value = await tool.execute({ session_id: 's1', mode: 'outline' }, exec('c'));
  assert.deepEqual(value.turns.map((t) => t.status), [...kinds, 'active']);
  for (const kind of kinds) assert.equal(value.statusCounts[kind], 1);
  assert.equal(value.statusCounts.active, 1);
});

test('a superseded unclosed turn is interrupted and exactly one turn stays active', async () => {
  const events = [
    ev(0, 'turn/start', { turn: 1 }),
    user(1, '一'),
    ev(2, 'turn/start', { turn: 2 }),
    user(3, '二'),
    ev(4, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    ev(5, 'turn/start', { turn: 3 }),
    user(6, '三'),
  ];
  const tool = transcriptTool({ s1: { events } });
  const value = await tool.execute({ session_id: 's1', mode: 'outline' }, exec('c'));
  assert.deepEqual(value.turns.map((t) => t.status), ['interrupted', 'completed', 'active']);
  assert.equal(value.turns.filter((t) => t.status === 'active').length, 1);
});

test('compaction counts success, failure, and standalone; failures do not mark turns', async () => {
  const events = [
    ev(0, 'compaction/end', { compactionId: 'f0', turn: null, error: 'boom' }),
    ev(1, 'turn/start', { turn: 1 }),
    user(2, '一'),
    ev(3, 'compaction/end', { compactionId: 'f1', turn: 1, error: 'boom' }),
    ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(5, 'compaction/end', { compactionId: 's0', turn: null }),
    ev(6, 'turn/start', { turn: 2 }),
    user(7, '二'),
    ev(8, 'compaction/end', { compactionId: 's1', turn: 2 }),
    ev(9, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ];
  const tool = transcriptTool({ s1: { events } });
  const value = await tool.execute({ session_id: 's1', mode: 'outline' }, exec('c'));
  assert.equal(value.compactionCount, 2);
  assert.equal(value.failedCompactionCount, 2);
  assert.equal(value.standaloneCompactionCount, 1);
  assert.equal(value.turns[0].hasCompaction, false);
  assert.equal(value.turns[1].hasCompaction, true);
  assert.ok(render(tool, value).includes('2 successful, 2 failed (1 standalone)'));
});

test('fork history stays in both modes', async () => {
  const events = [
    ev(0, 'session/end-seed', {}),
    ev(1, 'turn/start', { turn: 1 }),
    user(2, '继承的历史问题'),
    assistant(3, '新回答'),
    ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
  const tool = transcriptTool({ s1: { events, inheritedEventCount: 3 } });
  const outline = await tool.execute({ session_id: 's1', mode: 'outline' }, exec('c'));
  assert.equal(outline.inheritedTurns, 1);
  assert.equal(outline.turns[0].inherited, true);
  const transcript = await tool.execute({ session_id: 's1' }, exec('c'));
  assert.deepEqual(transcript.messages.map((m) => m.seq), [2, 3]);
  assert.ok(render(tool, transcript).includes('inherited events: 3'));
});

test('outline keeps the first human prompt and the last assistant text', async () => {
  const events = [
    ev(0, 'turn/start', { turn: 1 }),
    user(1, '首条'),
    assistant(2, '第一答'),
    user(3, '追加'),
    assistant(4, '最后一答'),
    ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
  const tool = transcriptTool({ s1: { events } });
  const value = await tool.execute({ session_id: 's1', mode: 'outline' }, exec('c'));
  const [t] = value.turns;
  assert.equal(t.userText, '首条');
  assert.equal(t.userMessageCount, 2);
  assert.equal(t.assistantText, '最后一答');
  assert.ok(render(tool, value).includes('(+1 more)'));
});

test('outline limit returns the latest turns and rejects transcript-only options', async () => {
  const events = [...turn(1, 0, 'completed'), ...turn(2, 4, 'aborted'), ...turn(3, 8, 'completed')];
  const tool = transcriptTool({ s1: { events } });
  const value = await tool.execute({ session_id: 's1', mode: 'outline', limit: 2 }, exec('c'));
  assert.deepEqual(value.turns.map((t) => t.turn), [2, 3]);
  assert.equal(value.totalTurns, 3);
  assert.equal(value.truncated, true);
  assert.equal(value.fromTurn, 2);
  assert.equal(value.toTurn, 3);
  assert.deepEqual(value.statusCounts, { completed: 2, aborted: 1 });
  const extras = [
    { query: 'x' },
    { context: 1 },
    { after_seq: 1 },
    { before_seq: 9 },
    { include_tools: true },
  ];
  for (const extra of extras) {
    await assert.rejects(
      () => tool.execute({ session_id: 's1', mode: 'outline', ...extra }, exec('c')),
      /is only supported in transcript mode/,
    );
  }
});

test('events outside turns are visible in outline counts and transcript', async () => {
  const events = [
    ev(0, 'request/header', {}),
    ev(1, 'session/end-seed', {}),
    user(2, '游离消息'),
    ev(3, 'turn/end', { turn: 9, reason: { kind: 'completed' } }),
  ];
  const tool = transcriptTool({ s1: { events } });
  const outline = await tool.execute({ session_id: 's1', mode: 'outline' }, exec('c'));
  assert.equal(outline.outsideTurnEvents, 3);
  const transcript = await tool.execute({ session_id: 's1' }, exec('c'));
  assert.deepEqual(transcript.messages.map((m) => m.seq), [2]);
});

test('outline seq anchors select exactly that turn in transcript mode', async () => {
  const events = [...turn(1, 0, 'completed'), ...turn(2, 4, 'completed')];
  const tool = transcriptTool({ s1: { events } });
  const outline = await tool.execute({ session_id: 's1', mode: 'outline' }, exec('c'));
  const target = outline.turns[1];
  const value = await tool.execute(
    { session_id: 's1', after_seq: target.startSeq - 1, before_seq: target.endSeq + 1 },
    exec('c'),
  );
  assert.deepEqual(value.messages.map((m) => m.seq), [5, 6]);
});

test('transcript pages toward older events across the character budget', async () => {
  const events = Array.from({ length: 30 }, (_x, i) =>
    assistant(i, `${i}:` + 'x'.repeat(1900 - String(i).length - 1)),
  );
  const tool = transcriptTool({ s1: { events } });
  const pages = [];
  let before;
  for (let page = 0; page < 10; page++) {
    const args = { session_id: 's1', limit: 80 };
    if (before !== undefined) args.before_seq = before;
    const value = await tool.execute(args, exec('c'));
    pages.unshift(value.messages.map((m) => m.seq));
    if (!value.messagesOmitted) break;
    before = value.fromSeq;
  }
  const all = pages.flat();
  assert.deepEqual(all, Array.from({ length: 30 }, (_x, i) => i));
  assert.equal(new Set(all).size, 30);
});

test('keyword search pages toward older hits with before_seq', async () => {
  const events = Array.from({ length: 10 }, (_x, i) => assistant(i, `hitword ${i}`));
  const tool = transcriptTool({ s1: { events } });
  const pages = [];
  let before;
  for (let page = 0; page < 10; page++) {
    const args = { session_id: 's1', query: 'hitword', context: 0, limit: 4 };
    if (before !== undefined) args.before_seq = before;
    const value = await tool.execute(args, exec('c'));
    pages.unshift(value.messages.map((m) => m.seq));
    if (value.matchedCount <= value.messages.length) break;
    before = value.fromSeq;
  }
  assert.deepEqual(pages.flat(), Array.from({ length: 10 }, (_x, i) => i));
});

test('text clipping is distinguished from omitted messages', async () => {
  const events = [assistant(0, 'y'.repeat(3000))];
  const tool = transcriptTool({ s1: { events } });
  const value = await tool.execute({ session_id: 's1' }, exec('c'));
  assert.equal(value.truncated, true);
  assert.equal(value.messagesOmitted, false);
  assert.equal(value.clippedContent, true);
  assert.equal(value.messages[0].text.length, 2000);
  assert.ok(value.messages[0].text.endsWith('…'));
  assert.ok(!render(tool, value).includes('next page:'));
});

test('one pagination rule: newest window plus an older hint', async () => {
  const events = Array.from({ length: 5 }, (_x, i) => assistant(i, `msg${i}`));
  const tool = transcriptTool({ s1: { events } });
  const limited = await tool.execute({ session_id: 's1', limit: 2 }, exec('c'));
  assert.deepEqual(limited.messages.map((m) => m.seq), [3, 4]);
  const text = render(tool, limited);
  assert.ok(text.includes('next page: older before_seq=3'));
  assert.ok(!text.includes('after_seq='));
  const zero = await tool.execute({ session_id: 's1', limit: 2, after_seq: 0 }, exec('c'));
  assert.deepEqual(zero.messages.map((m) => m.seq), [3, 4]);
  const ranged = await tool.execute({ session_id: 's1', after_seq: 1, before_seq: 4 }, exec('c'));
  assert.deepEqual(ranged.messages.map((m) => m.seq), [2, 3]);
  assert.ok(!render(tool, ranged).includes('next page:'));
});

test('tool result blocks name the call they belong to', async () => {
  const events = [
    user(0, 'search'),
    ev(1, 'tool/call', { callId: 'b1', name: 'bash', arguments: 'ls -la' }),
    ev(2, 'tool/call', { callId: 'g1', name: 'grep', arguments: '"x" .' }),
    ev(3, 'tool/result', {
      message: { toolCallId: 'g1', content: [{ type: 'text', text: 'matches' }], isError: false },
    }),
    ev(4, 'tool/result', {
      message: { toolCallId: 'b1', content: [{ type: 'text', text: 'files' }], isError: true },
    }),
  ];
  // renumber to the spec shape: results at seq 4 (grep, call #3) and 5 (bash, call #2)
  const renumbered = [
    user(0, 'search'),
    ev(2, 'tool/call', { callId: 'b1', name: 'bash', arguments: 'ls -la' }),
    ev(3, 'tool/call', { callId: 'g1', name: 'grep', arguments: '"x" .' }),
    ev(4, 'tool/result', {
      message: { toolCallId: 'g1', content: [{ type: 'text', text: 'matches' }], isError: false },
    }),
    ev(5, 'tool/result', {
      message: { toolCallId: 'b1', content: [{ type: 'text', text: 'files' }], isError: true },
    }),
  ];
  void events;
  const tool = transcriptTool({ s1: { events: renumbered } });
  const value = await tool.execute({ session_id: 's1', include_tools: true }, exec('c'));
  const text = render(tool, value);
  assert.ok(text.includes('[tool grep #4 ← call #3]'));
  assert.ok(text.includes('[tool bash (error) #5 ← call #2]'));
  assert.ok(text.includes('[tool bash #2]\n调用 bash：ls -la'));
});

test('web tool results keep only their skeleton', async () => {
  const longTail = 'z'.repeat(500);
  const searchText = [
    'Search results:',
    `- [Alpha](https://a.example) — ${longTail}`,
    `- [Beta](https://b.example) — ${longTail}`,
    'some other line',
    `- [Gamma](https://c.example) — ${longTail}`,
  ].join('\n');
  const fetchText = ['Fetched https://page.example/ (HTTP 200)', 'LONG_BODY_SHOULD_NOT_APPEAR', 'more'].join('\n');
  const events = [
    ev(0, 'tool/call', { callId: 'w1', name: 'web_search', arguments: '{"query":"x"}' }),
    ev(1, 'tool/result', { message: { toolCallId: 'w1', content: [{ type: 'text', text: searchText }] } }),
    ev(2, 'tool/call', { callId: 'w2', name: 'web_fetch', arguments: '{"url":"https://page.example/"}' }),
    ev(3, 'tool/result', { message: { toolCallId: 'w2', content: [{ type: 'text', text: fetchText }] } }),
  ];
  const tool = transcriptTool({ s1: { events } });
  const value = await tool.execute({ session_id: 's1', include_tools: true }, exec('c'));
  const search = value.messages.find((m) => m.seq === 1);
  assert.ok(search.text.startsWith('Sources (3):'));
  assert.ok(search.text.includes('- [Alpha](https://a.example)'));
  assert.ok(!search.text.includes(longTail));
  const fetched = value.messages.find((m) => m.seq === 3);
  assert.equal(fetched.text, 'Fetched https://page.example/ (HTTP 200)');
});

test('subagent settlements are kept as their own role and clipped to 500', async () => {
  const events = [
    user(0, '主线'),
    user(1, 'INJECTED_SKILL', 'skill-catalog'),
    user(2, 's'.repeat(800), 'subagent-settled'),
    user(3, 'INJECTED_AGENTMSG', 'agent-message'),
  ];
  const tool = transcriptTool({ s1: { events } });
  const value = await tool.execute({ session_id: 's1' }, exec('c'));
  assert.deepEqual(value.messages.map((m) => m.role), ['user', 'subagent']);
  const settled = value.messages.find((m) => m.role === 'subagent');
  assert.equal(settled.text.length, 500);
  assert.ok(settled.text.endsWith('…'));
  const text = render(tool, value);
  assert.ok(text.includes('[subagent #2]'));
  assert.ok(!text.includes('INJECTED'));
});

test('a turn starting at seq zero is readable with only before_seq', async () => {
  const events = [
    ev(0, 'turn/start', { turn: 1 }),
    user(1, '开头问题'),
    assistant(2, '开头回答'),
    ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
  const tool = transcriptTool({ s1: { events } });
  const value = await tool.execute({ session_id: 's1', before_seq: 4 }, exec('c'));
  assert.deepEqual(value.messages.map((m) => m.seq), [1, 2]);
});

test('outline turns use seq < inheritedEventCount for the inherited flag', async () => {
  const events = [...turn(1, 0, 'completed'), ...turn(2, 4, 'completed')];
  const tool = transcriptTool({ s1: { events, inheritedEventCount: 4 } });
  const value = await tool.execute({ session_id: 's1', mode: 'outline' }, exec('c'));
  assert.deepEqual(value.turns.map((t) => t.inherited), [true, false]);
  assert.equal(value.inheritedTurns, 1);
});
