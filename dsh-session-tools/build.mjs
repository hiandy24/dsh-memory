import { execFileSync } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, context } from 'esbuild';

const packageDir = dirname(fileURLToPath(import.meta.url));
const watch = process.argv.includes('--watch');

await rm(join(packageDir, 'lib'), { recursive: true, force: true });

const nodeOptions = {
  absWorkingDir: packageDir,
  entryPoints: ['src/index.ts'],
  outfile: 'lib/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  sourcemap: true,
  minify: !watch,
  target: 'node22',
  logLevel: 'info',
};

if (watch) {
  const ctx = await context(nodeOptions);
  await ctx.watch();
} else {
  await build(nodeOptions);
}

execFileSync(
  process.execPath,
  [join(packageDir, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json'],
  { cwd: packageDir, stdio: 'inherit' },
);
