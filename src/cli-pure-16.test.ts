import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke } from './cli-ext.test.fixture.js';

test('init records an absolute svega path in hooks and stays idempotent across repeated runs', async (t) => {
  const { cwd, home } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  const options = ['--cwd', cwd, '--home', home, '--json'];

  const first = await invoke('init', ...options);
  assert.equal(first.code, 0, first.stderr);
  const second = await invoke('init', ...options);
  assert.equal(second.code, 0, second.stderr);

  const claude = JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8'));
  const codex = JSON.parse(readFileSync(join(home, '.codex/hooks.json'), 'utf8'));
  assert.equal(claude.hooks.PreToolUse.length, 1);
  assert.equal(codex.hooks.PreToolUse.length, 1);
  const claudeCommand: string = claude.hooks.PreToolUse[0].hooks[0].command;
  assert.ok(claudeCommand.endsWith(' hook claude'), claudeCommand);
  assert.notEqual(claudeCommand, 'svega hook claude');
  assert.ok(claudeCommand.startsWith('/') || claudeCommand.startsWith("'/"), claudeCommand);

  const custom = await invoke('init', '--svega-bin', '/opt/custom bin/svega', ...options);
  assert.equal(custom.code, 0, custom.stderr);
  const third = await invoke('init', ...options);
  assert.equal(third.code, 0, third.stderr);
  const claudeAfter = JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8'));
  assert.equal(claudeAfter.hooks.PreToolUse.length, 1);
  assert.equal(claudeAfter.hooks.PreToolUse[0].hooks[0].command, claudeCommand);

  const doctor = await invoke('doctor', ...options);
  assert.equal(doctor.code, 0, doctor.stderr);
  assert.match(doctor.stdout, /"id": "harnesses",\s+"status": "ok"/);
});
