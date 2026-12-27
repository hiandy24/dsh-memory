import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
const persona = readFileSync(new URL('../PERSONA.md', import.meta.url), 'utf8');

test('bundle patch inserts only this package entries and leaves presets untouched', () => {
  assert.match(
    patch,
    /- insert:\s*\n {4}- id: dsh-memory-session-tools\s*\n {6}name: '@hiandy24\/dsh-memory'\s*\n {4}- id: dsh-memory\s*\n {6}name: '@hiandy24\/dsh-memory\/memory'/,
  );
  assert.doesNotMatch(patch, /^- id: preset-/m);
});

test('persona template is shipped separately and keeps the model variable', () => {
  assert.match(persona, /\{\{model\}\}/);
  assert.match(persona, /^# Personality$/m);
  assert.match(persona, /^# Before you finish$/m);
  assert.equal(patch.includes('You are a coding agent'), false);
});
