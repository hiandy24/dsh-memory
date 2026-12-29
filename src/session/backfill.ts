import { readdirSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { committedRolloutEvents, renderSessionFromEvents, writeRollout } from './saveRollout.ts';

export interface BackfillOptions {
  readonly sessionsRoot: string;
  readonly archivedIds: ReadonlySet<string>;
  readonly decode: (file: string) => string;
}

export interface BackfillReport {
  readonly written: string[];
  readonly skipped: string[];
  readonly failed: { readonly sessionId: string; readonly error: string }[];
}

function sessionIdOf(directory: string): string {
  return directory.replace(/~([0-9A-F]{4})/g, (_match, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}

function currentArtifact(dir: string): string | undefined {
  const names = readdirSync(dir);
  const matches: { name: string; version: number }[] = [];
  for (const name of names) {
    const match = /^session(?:\.v([1-9]\d*))?\.jsonl(?:\.zstd)?$/.exec(name);
    if (match) {
      matches.push({ name, version: Number(match[1] ?? 0) });
    }
  }
  if (matches.length === 0) return undefined;
  const newest = Math.max(...matches.map((entry) => entry.version));
  if (newest !== 4) {
    throw new Error(`unsupported session format v${newest}`);
  }
  const v4 = matches.filter((entry) => entry.version === 4);
  if (v4.length !== 1) {
    throw new Error('ambiguous or non-regular v4 session artifact');
  }
  const file = join(dir, v4[0].name);
  if (!statSync(file).isFile()) {
    throw new Error('ambiguous or non-regular v4 session artifact');
  }
  return file;
}

export async function backfillRollouts(options: BackfillOptions): Promise<BackfillReport> {
  const written: string[] = [];
  const skipped: string[] = [];
  const failed: { sessionId: string; error: string }[] = [];
  const projects = readdirSync(options.sessionsRoot, { withFileTypes: true }).filter(
    (entry) => entry.isDirectory() && (entry.name.startsWith('--') || entry.name === '_no-cwd'),
  );
  for (const project of projects) {
    const projectDir = join(options.sessionsRoot, project.name);
    const sessionDirs = readdirSync(projectDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    for (const sessionDir of sessionDirs) {
      const id = sessionIdOf(sessionDir.name);
      try {
        if (options.archivedIds.has(id)) {
          skipped.push(id);
          continue;
        }
        const dir = join(projectDir, sessionDir.name);
        const artifact = currentArtifact(dir);
        if (artifact === undefined) continue;
        const lines = options.decode(artifact).split('\n');
        if (lines[lines.length - 1] === '') lines.pop();
        const header = JSON.parse(lines[0]) as Record<string, any>;
        // Only a missing field defaults to 0; an explicit null (or any other
        // non-number) is an invalid header, not a top-level session.
        const depth = header.delegationDepth === undefined ? 0 : header.delegationDepth;
        if (
          header.type !== 'session' ||
          header.version !== 4 ||
          header.id !== id ||
          !Number.isSafeInteger(depth) ||
          depth < 0
        ) {
          throw new Error('invalid or mismatched v4 session header');
        }
        if (depth !== 0 || header.origin === 'subagent' || header.cwd === undefined) {
          skipped.push(id);
          continue;
        }
        const createdAt = header.createdAt;
        const cwd = header.cwd;
        let cwdIsDirectory = false;
        if (typeof cwd === 'string') {
          try {
            cwdIsDirectory = statSync(cwd).isDirectory();
          } catch {
            cwdIsDirectory = false;
          }
        }
        if (
          !Number.isSafeInteger(createdAt) ||
          createdAt < 0 ||
          typeof cwd !== 'string' ||
          cwd.length === 0 ||
          !isAbsolute(cwd) ||
          !cwdIsDirectory
        ) {
          throw new Error('cannot export without a valid creation time and existing absolute session cwd');
        }
        const events = lines.slice(1).map((line) => JSON.parse(line) as SessionEvent);
        const committed = committedRolloutEvents(events);
        if (committed.length === 0) {
          skipped.push(id);
          continue;
        }
        const rendered = renderSessionFromEvents(committed, { id, createdAt, cwd });
        const result = await writeRollout(rendered);
        written.push(result.path);
      } catch (error) {
        failed.push({
          sessionId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return { written, skipped, failed };
}
