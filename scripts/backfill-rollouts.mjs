import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { backfillRollouts } from '../src/session/backfill.ts';

function archivedIdsFrom(file) {
  const registry = JSON.parse(readFileSync(file, 'utf8'));
  const state = registry?.global;
  const ids = state?.archivedSessionIds === undefined ? [] : state.archivedSessionIds;
  const valid =
    registry?.unit?.name === 'workspace' &&
    registry?.unit?.version === 2 &&
    state?.initialized === true &&
    Array.isArray(state?.workspaceIds) &&
    Array.isArray(ids) &&
    ids.every((id) => typeof id === 'string' && id.length > 0);
  if (!valid) {
    throw new Error(`invalid/uninitialized workspace v2 archive registry: ${file}`);
  }
  return new Set(ids);
}

function decode(file) {
  if (file.endsWith('.zstd')) {
    return execFileSync('zstd', ['-qdc', '--', file], { encoding: 'utf8', maxBuffer: 1 << 28 });
  }
  return readFileSync(file, 'utf8');
}

try {
  const { values } = parseArgs({
    options: {
      root: { type: 'string' },
      'workspace-registry': { type: 'string' },
    },
  });
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  const sessionsRoot = resolve(values.root ?? join(home, 'sessions'));
  const registryFile = resolve(
    values['workspace-registry'] ?? join(dirname(sessionsRoot), 'storages', 'workspace.json'),
  );
  const archivedIds = archivedIdsFrom(registryFile);
  const report = await backfillRollouts({ sessionsRoot, archivedIds, decode });
  console.log(
    JSON.stringify(
      {
        written: report.written.length,
        skipped: report.skipped.length,
        failed: report.failed.length,
        failures: report.failed,
        paths: report.written,
      },
      null,
      2,
    ),
  );
  if (report.failed.length > 0) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`backfill: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
