import assert from 'node:assert/strict';

import { mkdirSync, readFileSync, readdirSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { fileURLToPath } from 'node:url';

import { fixture, invoke } from './cli-ext.test.fixture.js';

test('init writes routing, preferences, baseline and Zero-MCP harness settings', async (t) => {
  const { cwd, home, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const result = await invoke('init', '--cwd', cwd, '--home', home, '--no-pstack', '--preset', 'strict', '--yes', '--json');
  assert.equal(result.code, 0, result.stderr);
  const config = readFileSync(join(home, '.config/svega/config.json'), 'utf8');
  assert.match(config, /"mode": "off"/);
  assert.match(config, /"policyPreset": "strict"/);
  const agents = readFileSync(join(home, '.config/svega/agents.json'), 'utf8');
  assert.match(agents, /"implement": "claude"/);
  assert.match(agents, /"review": "codex"/);
  const bin = fileURLToPath(new URL('../bin/svega', import.meta.url));
  const posixWord = /^[\w./-]+$/.test(bin) ? bin : `'${bin.replaceAll("'", `'"'"'`)}'`;
  const word = process.platform === 'win32' ? `"${bin}"` : posixWord;
  const settings: { hooks: { PreToolUse: unknown } } = JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8'));
  assert.deepEqual(settings.hooks.PreToolUse, [{ matcher: 'Bash|Shell|Edit|Write|MultiEdit|NotebookEdit|apply_patch', hooks: [{ type: 'command', command: `${word} hook claude` }] }]);
  assert.ok(readdirSync(join(home, '.claude/skills')).includes('svega'));
  assert.match(result.stdout, /"message": "0 baseline fingerprints"/);
  assert.equal(git('status', '--porcelain').toString(), '');
});

test('onboarding also works before a Git worktree exists', async (t) => {
  const { root, home } = fixture(t);
  const result = await invoke('init', '--cwd', root, '--home', home, '--yes', '--json');
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /"id": "baseline",\s+"status": "warn"/);
  assert.match(readFileSync(join(home, '.config/svega/config.json'), 'utf8'), /"mode": "auto"/);
});
