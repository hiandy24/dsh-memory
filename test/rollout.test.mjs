import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  renderMarkdown,
  renderSessionFromEvents,
  rolloutFileName,
  writeRollout,
} from '../src/session/saveRollout.ts';

const ev = (seq, type, data, extra = {}) => ({ seq, time: 1000 + seq, type, data, ...extra });
const APP = { surfaceOp: 'append' };
const user = (seq, text, kind = 'user') =>
  ev(seq, 'user/message', { source: { kind }, content: [{ type: 'text', text }] }, APP);
const assistant = (seq, text, extraBlocks = []) =>
  ev(
    seq,
    'assistant/message',
    { message: { content: [{ type: 'text', text }, ...extraBlocks] } },
    APP,
  );
const CREATED = Date.UTC(2026, 10, 24, 7, 26, 31);

function basicEvents(title = '示例') {
  return [
    ev(0, 'session/title', { title }),
    ev(1, 'turn/start', { turn: 1 }),
    user(2, '问题'),
    assistant(3, '我来找一下'),
    ev(4, 'tool/call', { callId: 'c1', name: 'example', arguments: '{"q":"test"}' }),
    ev(5, 'tool/result', {
      message: { toolCallId: 'c1', content: [{ type: 'text', text: '结果文本' }], isError: false },
    }, APP),
    assistant(6, '回答'),
    ev(7, 'user/message', { source: { kind: 'agent' }, content: [{ type: 'text', text: 'injected-secret' }] }, APP),
    ev(8, 'assistant/message', { message: { content: [{ type: 'reasoning', text: 'private reasoning' }] } }, APP),
    ev(9, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
}

test('render includes user, tool and final text; injection and reasoning are omitted', () => {
  const cwd = '/tmp/proj';
  const rendered = renderSessionFromEvents(basicEvents(), { id: 's1', createdAt: CREATED, cwd });
  const md = renderMarkdown(rendered);
  assert.ok(md.startsWith('# 示例\n\n'));
  assert.ok(
    md.includes(
      `<!-- session: s1 · cwd: ${cwd} · tool calls: 1 · exported by dsh-session-tools -->`,
    ),
  );
  assert.ok(md.includes('> 问题'));
  assert.ok(md.includes('**Tool: `example`**'));
  assert.ok(md.includes('"q": "test"'));
  assert.ok(md.includes('结果文本'));
  assert.ok(md.endsWith('</details>\n\n回答\n'));
  assert.ok(!md.includes('injected-secret'));
  assert.ok(!md.includes('private reasoning'));
  assert.equal(rendered.messages, 4);
  assert.equal(rendered.toolCalls, 1);
});

for (const kind of ['aborted', 'error', 'interrupted']) {
  test(`tool-ended ${kind} turn does not promote progress to a final reply`, () => {
    const events = [
      ev(0, 'turn/start', { turn: 1 }),
      user(1, '问题'),
      assistant(2, '进度说明'),
      ev(3, 'tool/call', { callId: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' }),
      ev(4, 'tool/result', {
        message: { toolCallId: 'c1', content: [{ type: 'text', text: 'out' }], isError: kind === 'error' },
      }, APP),
      ev(5, 'turn/end', { turn: 1, reason: { kind } }),
    ];
    const rendered = renderSessionFromEvents(events, { id: 's1', createdAt: CREATED, cwd: '/tmp/proj' });
    const md = renderMarkdown(rendered);
    assert.ok(md.endsWith('</details>\n'));
    assert.ok(md.includes('进度说明'));
    assert.ok(md.indexOf('进度说明') < md.indexOf('</details>'));
  });
}

test('terminal tool-calling message, or assistant followed by steering, is not a final reply', () => {
  const toolEnded = [
    ev(0, 'turn/start', { turn: 1 }),
    user(1, 'q'),
    ev(2, 'tool/call', { callId: 'c1', name: 'read', arguments: '{}' }),
    ev(3, 'tool/result', {
      message: { toolCallId: 'c1', content: [{ type: 'text', text: 'r' }] },
    }, APP),
    assistant(4, 'done?', [{ type: 'tool-call', id: 'c2', name: 'read', arguments: '{}' }]),
    ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
  const md1 = renderMarkdown(
    renderSessionFromEvents(toolEnded, { id: 's1', createdAt: CREATED, cwd: '/tmp/proj' }),
  );
  assert.ok(md1.endsWith('</details>\n'));

  const steered = [
    ev(0, 'turn/start', { turn: 1 }),
    user(1, 'q'),
    assistant(2, 'progress'),
    user(3, 'stop'),
    ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
  const md2 = renderMarkdown(
    renderSessionFromEvents(steered, { id: 's1', createdAt: CREATED, cwd: '/tmp/proj' }),
  );
  assert.ok(md2.endsWith('</details>\n\n> stop\n'));
});

test('title changes overwrite exactly one private file under the creation-time path', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-rollout-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const header = { id: 'session-title-test', createdAt: CREATED, cwd };
  const first = renderSessionFromEvents(basicEvents('A'), header);
  const written1 = await writeRollout(first);
  assert.equal(written1.overwritten, false);
  const second = renderSessionFromEvents(basicEvents('B'), header);
  const written2 = await writeRollout(second);
  assert.equal(written2.path, written1.path);
  assert.equal(written2.overwritten, true);
  const dir = join(cwd, '.dsh', 'rollouts');
  assert.deepEqual(await readdir(dir), [written1.path.split('/').pop()]);
  const content = await readFile(written1.path, 'utf8');
  assert.ok(content.startsWith('# B\n'));
  if (process.platform !== 'win32') {
    const mode = (await stat(written1.path)).mode & 0o077;
    assert.equal(mode, 0);
  }
  assert.match(rolloutFileName(CREATED, '../other'), /^\d{8}T\d{6}Z-~[0-9a-f]{64}\.md$/);
  assert.match(rolloutFileName(CREATED, 'session-abc'), /^\d{8}T\d{6}Z-session-abc\.md$/);
  assert.throws(
    () => renderSessionFromEvents(basicEvents(), { id: 'x', createdAt: CREATED, cwd: '' }),
    /Rollout requires an absolute session cwd/,
  );
  assert.throws(() => rolloutFileName(-1, 'x'), /Invalid rollout header/);
  await assert.rejects(
    () => writeRollout({ ...second, cwd: 'relative/path' }),
    /Rollout requires an absolute session cwd/,
  );
});

test('maintains one existing legacy creation-time link without touching duplicate or unrelated files', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-rollout-legacy-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const id = 'session-12345678-1234-1234-1234-1234567890ab';
  const dir = join(cwd, '.dsh', 'rollouts');
  await mkdir(dir, { recursive: true });
  const stamp = rolloutFileName(CREATED, id).slice(0, '20261124T072631Z'.length);
  const marker = `<!-- session: ${id} · cwd: ${cwd} · tool calls: 1 · exported by dsh-session-tools -->`;
  const legacyName = `${stamp}-原始标题-${id}.md`;
  const legacyBody = `# 原始标题\n\n${marker}\n\nold body\n`;
  await writeFile(join(dir, legacyName), legacyBody, 'utf8');
  const duplicateName = `20200101T000000Z-旧副本-${id}.md`;
  await writeFile(join(dir, duplicateName), legacyBody, 'utf8');
  await writeFile(join(dir, `a-${id}.md`), 'leave me', 'utf8');

  const rendered = renderSessionFromEvents(basicEvents('新标题'), { id, createdAt: CREATED, cwd });
  const result = await writeRollout(rendered);
  assert.equal(result.path, join(dir, legacyName));
  assert.equal(result.overwritten, true);
  const after = (await readdir(dir)).sort();
  assert.deepEqual(after, [legacyName, duplicateName, `a-${id}.md`].sort());
  assert.equal(await readFile(join(dir, duplicateName), 'utf8'), legacyBody);
  assert.equal(await readFile(join(dir, `a-${id}.md`), 'utf8'), 'leave me');
  assert.ok((await readFile(result.path, 'utf8')).startsWith('# 新标题\n'));
  // second write reuses the same adopted file
  const again = await writeRollout(renderSessionFromEvents(basicEvents('再改'), { id, createdAt: CREATED, cwd }));
  assert.equal(again.path, result.path);
});

test('orphan tool results create an unknown tool segment; surfaceOp gates apply', () => {
  const events = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'tool/result', {
      message: { toolCallId: 'missing', content: [{ type: 'text', text: 'orphan result' }] },
    }, APP),
    ev(2, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'hidden shadow' }] }),
    ev(3, 'tool/call', { callId: 'c9', name: 'kept', arguments: '{"a":1}' }),
    ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
  const rendered = renderSessionFromEvents(events, { id: 's1', createdAt: CREATED, cwd: '/tmp/proj' });
  const md = renderMarkdown(rendered);
  assert.ok(md.includes('**Tool: `unknown`**'));
  assert.ok(md.includes('orphan result'));
  assert.ok(md.includes('**Tool: `kept`**'));
  assert.ok(!md.includes('hidden shadow'));
});

test('fences grow past backticks in content and empty user lines render as >', () => {
  const events = [
    ev(0, 'turn/start', { turn: 1 }),
    user(1, '第一行\n\n第三行'),
    ev(2, 'tool/call', { callId: 'c1', name: 'read', arguments: 'not json ```code```' }),
    ev(3, 'tool/result', {
      message: { toolCallId: 'c1', content: [{ type: 'text', text: 'has ```fence``` inside' }] },
    }, APP),
    ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
  const rendered = renderSessionFromEvents(events, { id: 's1', createdAt: CREATED, cwd: '/tmp/proj' });
  const md = renderMarkdown(rendered);
  assert.ok(md.includes('> 第一行\n>\n> 第三行'));
  assert.ok(md.includes('````json\nnot json ```code```\n````'));
  assert.ok(md.includes('````\nhas ```fence``` inside\n````'));
  assert.ok(md.endsWith('\n') && !md.endsWith('\n\n'));
});

test('unreadable legacy candidate aborts instead of writing a duplicate canonical rollout', async (t) => {
  if (process.platform === 'win32') return;
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-rollout-legacy-unreadable-'));
  const id = 'session-12345678-1234-1234-1234-1234567890ab';
  const dir = join(cwd, '.dsh', 'rollouts');
  await mkdir(dir, { recursive: true });
  const stamp = rolloutFileName(CREATED, id).slice(0, '20261124T072631Z'.length);
  const legacyName = `${stamp}-原始标题-${id}.md`;
  const marker = `<!-- session: ${id} · cwd: ${cwd} · tool calls: 1 · exported by dsh-session-tools -->`;
  await writeFile(join(dir, legacyName), `# 标题\n\n${marker}\n\nold\n`, 'utf8');
  await chmod(join(dir, legacyName), 0o000);
  t.after(async () => {
    await chmod(join(dir, legacyName), 0o600).catch(() => {});
    await rm(cwd, { recursive: true, force: true });
  });
  const rendered = renderSessionFromEvents(basicEvents('新标题'), { id, createdAt: CREATED, cwd });
  await assert.rejects(writeRollout(rendered), /failed to inspect legacy rollout candidate/);
  assert.deepEqual(await readdir(dir), [legacyName], 'no canonical duplicate was written');
});
