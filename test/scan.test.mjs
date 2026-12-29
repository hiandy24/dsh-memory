import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, open, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { updateMemory } from '../src/memory/run.ts'
import { readState, storeFor, writeState } from '../src/memory/store.ts'

async function fixture(t, ids) {
  const tmp = await realpath(tmpdir())
  const cwd = await mkdtemp(join(tmp, 'dsh-scan-'))
  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = join(cwd, 'home')
  t.after(async () => {
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
    assert.equal(dirname(await realpath(cwd)), tmp)
    await rm(cwd, { recursive: true, force: true })
  })
  const dir = join(cwd, '.dsh', 'rollouts')
  await mkdir(dir, { recursive: true })
  const path = id => join(dir, `20260101T000000Z-${id}.md`)
  const put = (id, text, target = path(id)) => writeFile(target, `# Session\n\n<!-- session: ${id} · cwd: ${cwd} · test -->\n\n> ${text}\n`)
  const warnings = []
  const input = {
    cwd, archivedSessionIds: [], signal: new AbortController().signal,
    route: { provider: 'test', model: 'test' },
    logger: { info() {}, warn(...args) { warnings.push(args.join(' ')) } },
    sessionQuery: { async listSessions() {
      return ids.map(id => ({ header: { id, cwd, createdAt: Date.UTC(2026, 0, 1) } }))
    } },
    llm: { async *stream() {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'NO_CHANGES' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } },
  }
  const probe = await open(join(cwd, 'probe'), 'w')
  const reads = t.mock.method(Object.getPrototypeOf(probe), 'readFile')
  await probe.close()
  async function scan(expectedReads, expectedChanges, archivedSessionIds = []) {
    reads.mock.resetCalls()
    const result = await updateMemory({ ...input, archivedSessionIds })
    assert.equal(reads.mock.callCount(), expectedReads)
    assert.equal(result.changed, expectedChanges)
  }
  return { scan, put, path, warnings, store: storeFor(cwd) }
}

test('only consumed files skip body reads; missing rollouts can be backfilled', async t => {
  const { put, scan, store } = await fixture(t, ['a', 'b', 'c', 'late'])
  for (const id of ['a', 'b', 'c']) await put(id, id)
  await scan(3, 2)
  await scan(1, 1)
  await scan(0, 0)
  await put('late', 'backfill')
  await scan(1, 1)
  const old = await readState(store)
  delete old.sessions.a.fingerprint
  await writeState(store, old)
  await scan(1, 0)
  assert.equal((await readState(store)).sessions.a.at, old.sessions.a.at)
  await scan(0, 0)
})

test('same-size rewrites with restored mtime, hard links and archive restoration', async t => {
  const { path, put, scan, warnings } = await fixture(t, ['a', 'b'])
  const file = path('a')
  const archived = `${file}.archived`
  await put('a', 'old')
  await put('b', 'other')
  await utimes(file, 1000, 1000)
  await scan(2, 2)
  await scan(0, 0)
  const before = await stat(file, { bigint: true })
  await put('a', 'new')
  await utimes(file, 1000, 1000)
  const after = await stat(file, { bigint: true })
  assert.equal(before.size, after.size)
  assert.equal(before.mtimeNs, after.mtimeNs)
  await scan(1, 1)
  await scan(0, 0)
  await utimes(file, 2000, 2000)
  await scan(1, 0)
  await scan(0, 0)
  await rename(file, archived)
  await scan(0, 0, ['a'])
  await put('a', 'restored', archived)
  await rename(archived, file)
  await scan(1, 1)
  await scan(0, 0)
  await link(file, archived)
  await scan(0, 0)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /unsafe or oversized/)
})
