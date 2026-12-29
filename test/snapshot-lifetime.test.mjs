import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { registerMemoryInjection } from '../src/memory/inject.ts'
import { storeFor } from '../src/memory/store.ts'

test('a late summary read cannot repopulate a disposed session id', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-snapshot-'))
  const home = process.env.DSH_HOME
  t.after(() => {
    if (home === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = home
    rmSync(cwd, { recursive: true, force: true })
  })
  process.env.DSH_HOME = cwd
  const store = storeFor(cwd)
  mkdirSync(store.root, { recursive: true })
  writeFileSync(store.summaryPath, 'old snapshot')
  const handlers = new Map()
  const ctx = { on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name) } }
  t.after(registerMemoryInjection(ctx, console))
  const session = { id: 'same', header: { cwd }, deriveMessages: () => [] }
  const step = (session) => handlers.get('agent/pre-step')(
    { agent: { session }, step: 1, signal: new AbortController().signal },
    () => ({ kind: 'accept', messages: [] }),
  )
  const pending = step(session)
  // Resume the handler past await next(), before fs.readFile can complete.
  await Promise.resolve()
  handlers.get('session/disposed')(session)
  const stale = await pending
  writeFileSync(store.summaryPath, 'new snapshot')
  const restored = await step({ ...session })
  assert.match(restored.messages[0].content[0].text, /new snapshot/)
  assert.deepEqual(stale.messages, [])
})
