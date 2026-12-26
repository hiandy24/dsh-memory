import { execFileSync } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, context } from 'esbuild'

const packageDir = dirname(fileURLToPath(import.meta.url))
const watch = process.argv.includes('--watch')

await rm(join(packageDir, 'lib'), { recursive: true, force: true })

const nodeOptions = {
  absWorkingDir: packageDir,
  entryPoints: [
    { in: 'src/index.ts', out: 'index' },
    { in: 'src/memory-entry.ts', out: 'memory' },
    { in: 'scripts/backfill-rollouts.mjs', out: 'backfill-rollouts' },
  ],
  outdir: 'lib',
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  sourcemap: true,
  minify: !watch,
  target: 'node22',
  logLevel: 'info',
}

if (watch) {
  const nodeContext = await context(nodeOptions)
  await nodeContext.watch()
} else {
  await build(nodeOptions)
}

const tsc = join(packageDir, 'node_modules/typescript/bin/tsc')
execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], { cwd: packageDir, stdio: 'inherit' })
