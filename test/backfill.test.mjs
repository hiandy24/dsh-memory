import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { backfillRollouts } from '../src/session/backfill.ts';

test('backfill keeps committed turns and late titles, never publishing an unfinished tail', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-backfill-turns-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const id = 'session-a';
  const dir = join(cwd, '--project--', id);
  await mkdir(dir, { recursive: true });
  const header = { type: 'session', version: 4, id, createdAt: 1, cwd, isSeeded: false };
  const run = async (events) => {
    const lines = [header, ...events.map((event, seq) => ({ ...event, seq, time: seq + 1 }))];
    await writeFile(join(dir, 'session.v4.jsonl'), lines.map(x => JSON.stringify(x)).join('\n') + '\n');
    return backfillRollouts({ sessionsRoot: cwd, archivedIds: new Set(), decode: f => readFileSync(f, 'utf8') });
  };
  const open = (turn, text) => [
    { type: 'turn/start', data: { turn } },
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } },
  ];
  const { written: [path] } = await run([
    ...open(1, 'committed'),
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', data: { title: 'late title' } },
    ...open(2, 'pending'),
  ]);
  const text = await readFile(path, 'utf8');
  assert.match(text, /^# late title\n/);
  assert.match(text, /> committed/);
  assert.doesNotMatch(text, /pending/);
  for (const events of [[], open(1, 'unfinished')]) {
    assert.deepEqual(await run(events), { written: [], skipped: [id], failed: [] });
    assert.equal(await readFile(path, 'utf8'), text);
  }
});
