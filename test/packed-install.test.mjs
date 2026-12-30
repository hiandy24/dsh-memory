import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { access, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const packageDir = fileURLToPath(new URL('..', import.meta.url))
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'

test('packed package installs into a clean project and exposes both entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-memory-packed-'))
  const packDir = join(root, 'pack')
  const projectDir = join(root, 'project')
  const packageRoot = join(projectDir, 'node_modules', '@hiandy24', 'dsh-memory')

  try {
    await mkdir(packDir, { recursive: true })
    execFileSync(npm, ['run', 'build', '--silent'], {
      cwd: packageDir,
      stdio: 'pipe',
    })
    const packed = JSON.parse(
      execFileSync(
        npm,
        ['pack', '--ignore-scripts', '--pack-destination', packDir, '--json'],
        { cwd: packageDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ),
    )
    assert.equal(packed.length, 1)
    const tarball = resolve(packDir, basename(packed[0].filename))

    // Reuse the already-installed local dependency cache through symlinks. This
    // keeps the project isolated while ensuring package imports never hit the
    // network (the package's DSH peers are intentionally not bundled).
    const sourceNodeModules = join(packageDir, 'node_modules')
    const projectNodeModules = join(projectDir, 'node_modules')
    await mkdir(projectNodeModules, { recursive: true })
    for (const entry of await readdir(sourceNodeModules, { withFileTypes: true })) {
      if (entry.name === '@hiandy24') continue
      if (entry.name.startsWith('@')) {
        const sourceScope = join(sourceNodeModules, entry.name)
        const projectScope = join(projectNodeModules, entry.name)
        await mkdir(projectScope, { recursive: true })
        for (const scoped of await readdir(sourceScope, { withFileTypes: true })) {
          await symlink(join(sourceScope, scoped.name), join(projectScope, scoped.name), scoped.isDirectory() ? 'dir' : 'file')
        }
      } else {
        await symlink(
          join(sourceNodeModules, entry.name),
          join(projectNodeModules, entry.name),
          entry.isDirectory() ? 'dir' : 'file',
        )
      }
    }

    await mkdir(packageRoot, { recursive: true })
    execFileSync('tar', ['-xzf', tarball, '-C', packageRoot, '--strip-components=1'])
    await writeFile(join(projectDir, 'package.json'), '{"private":true,"type":"module"}\n')

    const requiredFiles = [
      'package.json',
      'cordis.patch.yml',
      'icon.svg',
      'memory/icon.svg',
      'locale/en.json',
      'locale/zh.json',
      'memory/locale/en.json',
      'memory/locale/zh.json',
      'lib/index.js',
      'lib/index.js.map',
      'lib/memory.js',
      'lib/memory.js.map',
      'lib/backfill-rollouts.js',
      'lib/backfill-rollouts.js.map',
      'lib/types/index.d.ts',
      'lib/types/memory-entry.d.ts',
    ]
    for (const relativePath of requiredFiles) {
      const file = join(packageRoot, relativePath)
      await access(file).catch(() => assert.fail(`packed package is missing ${relativePath}`))
    }

    const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
    assert.equal(manifest.exports['.'].default, './lib/index.js')
    assert.equal(manifest.exports['./memory'].default, './lib/memory.js')
    assert.match(await readFile(join(packageRoot, 'cordis.patch.yml'), 'utf8'), /dsh-memory-session-tools/)
    assert.match(await readFile(join(packageRoot, 'cordis.patch.yml'), 'utf8'), /dsh-memory\/memory/)

    const probe = join(projectDir, 'probe.mjs')
    await writeFile(
      probe,
      [
        "import * as root from '@hiandy24/dsh-memory'",
        "import * as memory from '@hiandy24/dsh-memory/memory'",
        'console.log(JSON.stringify({ rootApply: typeof root.apply, rootName: root.name, memoryApply: typeof memory.apply, memoryName: memory.name }))',
        '',
      ].join('\n'),
    )
    const loaded = JSON.parse(execFileSync(process.execPath, [probe], { cwd: projectDir, encoding: 'utf8' }))
    assert.deepEqual(loaded, {
      rootApply: 'function',
      rootName: 'dsh-session-tools',
      memoryApply: 'function',
      memoryName: 'dsh-memory',
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
