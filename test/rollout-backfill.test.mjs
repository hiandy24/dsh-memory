import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'backfill-rollouts.mjs');
const BUILT_CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'backfill-rollouts.js');
const CREATED = Date.UTC(2026, 10, 24, 7, 26, 31);
const APP = { surfaceOp: 'append' };

const ev = (seq, type, data, extra = {}) => ({ seq, time: 1000 + seq, type, data, ...extra });
function eventsFor(question) {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: question }] }, APP),
    ev(2, 'assistant/message', { message: { content: [{ type: 'text', text: 'answer' }] } }, APP),
    ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
}

async function writeSession(root, projectDir, encodedId, header, events, { zstd = false, rawTail } = {}) {
  const dir = join(root, projectDir, encodedId);
  await mkdir(dir, { recursive: true });
  const lines = [JSON.stringify(header), ...events.map((e) => (typeof e === 'string' ? e : JSON.stringify(e)))];
  if (rawTail !== undefined) lines.push(rawTail);
  const text = lines.join('\n') + '\n';
  const name = zstd ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl';
  await writeFile(join(dir, name), zstd ? zstdCompressSync(text) : text);
  return dir;
}

function validRegistry(archivedSessionIds, version = 2) {
  return {
    unit: { name: 'workspace', version },
    global: {
      initialized: true,
      workspaceIds: [],
      ...(archivedSessionIds === undefined ? {} : { archivedSessionIds }),
    },
    tables: { workspaces: {} },
  };
}

async function writeRegistry(home, value) {
  const file = join(home, 'storages', 'workspace.json');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
  return file;
}

function runCli(args, env) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

async function rolloutFiles(cwd) {
  const dir = join(cwd, '.dsh', 'rollouts');
  if (!existsSync(dir)) return [];
  return readdir(dir);
}

test('real CLI reads the selected workspace registry, skips encoded archived IDs, and reruns one identical snapshot', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-backfill-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, '$HOME data', 'home');
  const root = join(home, 'sessions');
  const cwd = join(base, 'proj');
  await mkdir(cwd, { recursive: true });
  await writeRegistry(home, validRegistry(['archived/one']));

  // archived session with a corrupt body: must be skipped without being read
  await writeSession(
    root,
    '--proj--',
    'archived~002Fone',
    { type: 'session', version: 4, id: 'archived/one', createdAt: CREATED, cwd, isSeeded: false },
    [],
    { rawTail: 'not json at all {{{' },
  );
  // subagent/depth child: skipped
  await writeSession(
    root,
    '--proj--',
    'child-1',
    {
      type: 'session', version: 4, id: 'child-1', createdAt: CREATED, cwd,
      isSeeded: false, delegationDepth: 1, origin: 'subagent',
    },
    eventsFor('child question'),
  );
  // ordinary session, zstd-compressed: written
  await writeSession(
    root,
    '--proj--',
    'ordinary-1',
    { type: 'session', version: 4, id: 'ordinary-1', createdAt: CREATED, cwd, isSeeded: false },
    eventsFor('ordinary question'),
    { zstd: true },
  );

  const env = { HOME: join(base, 'elsewhere-home'), DSH_HOME: home };
  const first = runCli(['--root', root], env);
  assert.equal(first.status, 0, first.stderr);
  const report1 = JSON.parse(first.stdout);
  assert.equal(report1.written, 1);
  assert.equal(report1.skipped, 2);
  assert.equal(report1.failed, 0);
  const files1 = await rolloutFiles(cwd);
  assert.equal(files1.length, 1);
  const path1 = join(cwd, '.dsh', 'rollouts', files1[0]);
  const bytes1 = await readFile(path1);

  const second = runCli(['--root', root], env);
  assert.equal(second.status, 0, second.stderr);
  const report2 = JSON.parse(second.stdout);
  assert.deepEqual(report2.paths, report1.paths);
  const files2 = await rolloutFiles(cwd);
  assert.deepEqual(files2, files1);
  assert.deepEqual(await readFile(path1), bytes1);
});

test('missing depth defaults to ordinary, subagent origin and header without cwd remain out of scope', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-backfill-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const root = join(home, 'sessions');
  const cwd = join(base, 'proj');
  await mkdir(cwd, { recursive: true });
  // old v2 shape without archivedSessionIds is valid
  await writeRegistry(home, validRegistry(undefined));

  await writeSession(
    root,
    '--proj--',
    'ordinary-1',
    { type: 'session', version: 4, id: 'ordinary-1', createdAt: CREATED, cwd, isSeeded: false },
    eventsFor('q1'),
  );
  await writeSession(
    root,
    '--proj--',
    'sub-1',
    {
      type: 'session', version: 4, id: 'sub-1', createdAt: CREATED, cwd,
      isSeeded: false, origin: 'subagent',
    },
    eventsFor('q2'),
  );
  await writeSession(
    root,
    '_no-cwd',
    'lonely-1',
    { type: 'session', version: 4, id: 'lonely-1', createdAt: CREATED, isSeeded: false },
    eventsFor('q3'),
  );

  const result = runCli(['--root', root], { DSH_HOME: home, HOME: base });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual([report.written, report.skipped, report.failed], [1, 2, 0]);
});

test('missing or invalid authoritative registry never falls back to another root or starts any writes', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-backfill-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  // a decoy valid home that must never be used as a fallback
  const decoyHome = join(base, 'decoy-home');
  await writeRegistry(decoyHome, validRegistry([]));
  await mkdir(join(decoyHome, 'storages'), { recursive: true });
  await writeFile(
    join(decoyHome, 'storages', 'retention.json'),
    JSON.stringify({ sessions: {} }),
    'utf8',
  );

  const cases = ['missing', '{}', 'not json {{{', JSON.stringify({ sessions: {} })];
  for (let i = 0; i < cases.length; i++) {
    const home = join(base, `home-${i}`);
    const root = join(home, 'sessions');
    const cwd = join(base, `proj-${i}`);
    await mkdir(cwd, { recursive: true });
    if (cases[i] !== 'missing') {
      await writeRegistry(home, cases[i]);
    }
    await writeSession(
      root,
      '--proj--',
      'ordinary-1',
      { type: 'session', version: 4, id: 'ordinary-1', createdAt: CREATED, cwd, isSeeded: false },
      eventsFor('q'),
    );
    const result = runCli(['--root', root], { DSH_HOME: decoyHome, HOME: base });
    assert.notEqual(result.status, 0, `case ${i} should fail`);
    assert.deepEqual(await readdir(cwd), []);
  }

  // pointing at a valid custom registry succeeds
  const home = join(base, 'home-custom');
  const root = join(home, 'sessions');
  const cwd = join(base, 'proj-custom');
  await mkdir(cwd, { recursive: true });
  await writeSession(
    root,
    '--proj--',
    'ordinary-1',
    { type: 'session', version: 4, id: 'ordinary-1', createdAt: CREATED, cwd, isSeeded: false },
    eventsFor('q'),
  );
  const customRegistry = join(base, 'custom-workspace.json');
  await writeFile(customRegistry, JSON.stringify(validRegistry([])), 'utf8');
  const ok = runCli(['--root', root, '--workspace-registry', customRegistry], { DSH_HOME: decoyHome, HOME: base });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).written, 1);
});

test('bad records, mismatched identity and missing cwd are reported with nonzero exit and no unintended paths', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-backfill-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const root = join(home, 'sessions');
  const cwd = join(base, 'proj-good');
  await mkdir(cwd, { recursive: true });
  await writeRegistry(home, validRegistry([]));
  const missingCwd = join(base, 'gone-missing-xyz');

  await writeSession(
    root, '--proj--', 'good-1',
    { type: 'session', version: 4, id: 'good-1', createdAt: CREATED, cwd, isSeeded: false },
    eventsFor('good q'),
  );
  await writeSession(
    root, '--proj--', 'broken-1',
    { type: 'session', version: 4, id: 'broken-1', createdAt: CREATED, cwd, isSeeded: false },
    ['this is not json'],
  );
  await writeSession(
    root, '--proj--', 'wrong-id',
    { type: 'session', version: 4, id: 'someone-else', createdAt: CREATED, cwd, isSeeded: false },
    eventsFor('q'),
  );
  await writeSession(
    root, '--proj--', 'missing-cwd',
    { type: 'session', version: 4, id: 'missing-cwd', createdAt: CREATED, cwd: missingCwd, isSeeded: false },
    eventsFor('q'),
  );
  await writeSession(
    root, '--proj--', 'relative-cwd',
    { type: 'session', version: 4, id: 'relative-cwd', createdAt: CREATED, cwd: 'relative.elsewhere', isSeeded: false },
    eventsFor('q'),
  );

  const result = runCli(['--root', root], { DSH_HOME: home, HOME: base });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.written, 1);
  assert.equal(report.failed, 4);
  const failedIds = report.failures.map((f) => f.sessionId).sort();
  assert.deepEqual(failedIds, ['broken-1', 'missing-cwd', 'relative-cwd', 'wrong-id']);
  for (const failure of report.failures) {
    assert.equal(typeof failure.error, 'string');
    assert.ok(failure.error.length > 0);
  }
  assert.equal(existsSync(missingCwd), false);
  assert.equal(existsSync(join(base, 'relative.elsewhere')), false);
  assert.equal((await rolloutFiles(cwd)).length, 1);
});

test('explicit null delegationDepth is an invalid header, not a missing depth', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-backfill-null-depth-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const root = join(home, 'sessions');
  const cwd = join(base, 'proj');
  await mkdir(cwd, { recursive: true });
  await writeRegistry(home, validRegistry([]));
  await writeSession(root, '--proj--', 'null-depth', {
    type: 'session', version: 4, id: 'null-depth', cwd, createdAt: CREATED, delegationDepth: null, isSeeded: false,
  }, eventsFor('q'));
  const res = runCli(['--root', root], { DSH_HOME: home });
  assert.notEqual(res.status, 0);
  const report = JSON.parse(res.stdout);
  assert.equal(report.written, 0);
  assert.equal(report.failed, 1);
  assert.equal(report.failures[0].sessionId, 'null-depth');
  assert.match(report.failures[0].error, /invalid or mismatched v4 session header/);
  assert.equal((await rolloutFiles(cwd)).length, 0);
});

test('built lib CLI runs from a node_modules layout and decodes multi-frame zstd', async (t) => {
  assert.ok(
    existsSync(BUILT_CLI),
    `missing built CLI at ${BUILT_CLI}; run npm run build (npm run check builds before test)`,
  );
  assert.ok(existsSync(`${BUILT_CLI}.map`), `missing built CLI source map at ${BUILT_CLI}.map`);

  const base = await mkdtemp(join(tmpdir(), 'dsh-backfill-built-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const libDir = join(base, 'node_modules', '@hiandy24', 'dsh-memory', 'lib');
  await mkdir(libDir, { recursive: true });
  const cli = join(libDir, 'backfill-rollouts.js');
  await copyFile(BUILT_CLI, cli);
  await copyFile(`${BUILT_CLI}.map`, `${cli}.map`);

  const home = join(base, 'home');
  const root = join(home, 'sessions');
  const cwd = join(base, 'proj');
  await mkdir(cwd, { recursive: true });
  await writeRegistry(home, validRegistry([]));

  // A real DSH log is a concatenation of zstd frames; split at the header line to
  // make sure the CLI decodes every frame instead of only the first one.
  const dir = join(root, '--proj--', 'multi-frame');
  await mkdir(dir, { recursive: true });
  const header = { type: 'session', version: 4, id: 'multi-frame', createdAt: CREATED, cwd, isSeeded: false };
  const text = [
    JSON.stringify(header),
    ...eventsFor('multi-frame question').map((event) => JSON.stringify(event)),
  ].join('\n') + '\n';
  const split = text.indexOf('\n') + 1;
  await writeFile(
    join(dir, 'session.v4.jsonl.zstd'),
    Buffer.concat([zstdCompressSync(text.slice(0, split)), zstdCompressSync(text.slice(split))]),
  );

  const result = spawnSync(process.execPath, [cli, '--root', root], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: home, HOME: base },
  });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.written, 1);
  assert.equal(report.skipped, 0);
  assert.equal(report.failed, 0);
  const files = await rolloutFiles(cwd);
  assert.equal(files.length, 1);
  assert.match(await readFile(join(cwd, '.dsh', 'rollouts', files[0]), 'utf8'), /multi-frame question/);
});


test('accepts a workspace v3 registry (DSH 0.4 shape)', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-backfill-v3-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const root = join(home, 'sessions');
  const cwd = join(base, 'proj');
  await mkdir(cwd, { recursive: true });
  await writeRegistry(home, validRegistry(undefined, 3));
  await writeSession(
    root,
    '--proj--',
    'ordinary-v3',
    { type: 'session', version: 4, id: 'ordinary-v3', createdAt: CREATED, cwd, isSeeded: false },
    eventsFor('q-v3'),
  );
  const result = runCli(['--root', root], { DSH_HOME: home, HOME: base });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual([report.written, report.skipped, report.failed], [1, 0, 0]);
});
