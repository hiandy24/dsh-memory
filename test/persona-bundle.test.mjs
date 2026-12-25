// The bundle patch carries a preset-standard override whose only intended
// difference from the shipped standard declaration is the persona prefix.
// Guard that restatement here: the overridden plugin list must stay identical
// to the shipped one (ids and order), and the persona must be the charter.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const patchText = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
const patchLines = patchText.split('\n');

// Plugin ids of the preset-standard override, in order.
function overridePluginIds() {
  const start = patchLines.findIndex((l) => l.startsWith('- id: preset-standard'));
  assert.ok(start >= 0, 'bundle patch must override preset-standard');
  const ids = [];
  for (const line of patchLines.slice(start)) {
    const m = /^ {6}- id: (.+)$/.exec(line);
    if (m) ids.push(m[1].trim());
    else if (ids.length > 0 && /^- id:/.test(line)) break;
  }
  return ids;
}

const EXPECTED_IDS = [
  'persona', 'agent-instructions', 'time-context', 'tool-bash', 'tool-pwsh',
  'tool-fs', 'tool-fs-search', 'tool-jobs', 'tool-schedule', 'skill-filesystem',
  'tool-skill', 'command-goal', 'tool-goal', 'planning', 'compaction',
  'delegation', 'tool-ask-user', 'tool-todo', 'tool-web', 'tool-cordis',
  'present', 'tool-document', 'tool-plugin-manager', 'tool-plugin-market',
];

test('bundle patch registers both entries and overrides preset-standard only', () => {
  assert.match(patchText, /- insert:\s*\n {4}- id: dsh-memory-session-tools\s*\n {6}name: '@hiandy24\/dsh-memory'\s*\n {4}- id: dsh-memory\s*\n {6}name: '@hiandy24\/dsh-memory\/memory'/);
  const overrides = patchLines.filter((l) => /^- id: preset-/.test(l));
  assert.deepEqual(overrides, ['- id: preset-standard'], 'only standard is overridden');
});

test('standard override restates the shipped plugin list (ids in order)', () => {
  assert.deepEqual(overridePluginIds(), EXPECTED_IDS);
});

test('standard override carries the bundled charter persona', () => {
  assert.ok(patchText.includes('You are a coding agent powered by {{model}}. You and the user share a workspace.'));
  assert.ok(patchText.includes('# Personality'));
  assert.ok(patchText.includes('# Before you finish'));
  assert.ok(patchText.includes('tool-document'), 'standard-only tool-document is kept');
  assert.ok(!patchText.includes('excludedSkills'), 'cordis-only skill exclusions are not carried over');
});

test('standard override matches the shipped declaration except persona (when DSH is installed)', (t) => {
  const installDir = process.env.DSH_INSTALL_DIR;
  if (!installDir) return t.skip('DSH_INSTALL_DIR not set');
  const shippedPath = join(
    installDir, 'node_modules', '@deepseek-ai', 'dsh-web-app', 'presets', 'standard.patch.yml',
  );
  if (!existsSync(shippedPath)) return t.skip(`shipped preset not found at ${shippedPath}`);

  const shipped = readFileSync(shippedPath, 'utf8').split('\n');
  const cfgStart = shipped.findIndex((l, i) => l.trim() === 'config:' && i < 15);
  assert.ok(cfgStart >= 0, 'shipped preset has a config block');
  // Whitespace-normalized comparison: a long scalar may be re-wrapped by an
  // editor without changing its meaning, so compare collapsed lines.
  const norm = (s) => s.replace(/\s+/g, ' ').trim();
  const patchSet = new Set(patchLines.map(norm));
  // Long shipped lines may be folded in the patch; also join a shipped line
  // with a following continuation when the patch split it. Folding joins with
  // a single space, which the normalization above already absorbs only if the
  // split point had whitespace. Handle both directions by also checking the
  // shipped line with all whitespace removed.
  const squash = (s) => s.replace(/\s+/g, '');
  const patchSquashed = squash(patchText);
  const missing = [];
  for (const line of shipped.slice(cfgStart)) {
    const d = line.startsWith('    ') ? line.slice(4) : line;
    if (d.trimStart().startsWith('prefix: You are a coding agent powered by')) continue;
    if (d.trim() === '') continue;
    if (!patchSet.has(norm(d)) && !patchSquashed.includes(squash(d))) missing.push(d);
  }
  assert.deepEqual(missing, [], 'every shipped non-persona line must be restated (modulo re-wrapping)');
});
