import assert from 'node:assert/strict';

import { mkdirSync, readFileSync, rmSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { fixture, invoke } from './cli-ext.test.fixture.js';

test('re-running init routes only to currently detected harnesses', async (t) => {
  const { cwd, home } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const options = ['--cwd', cwd, '--home', home, '--json'];
  assert.equal((await invoke('init', ...options)).code, 0);
  rmSync(join(home, '.codex'), { recursive: true });
  const refreshed = await invoke('init', ...options);
  assert.equal(refreshed.code, 0, refreshed.stderr);
  const agents = readFileSync(join(home, '.config/svega/agents.json'), 'utf8');
  assert.match(agents, /"harness": "claude"/);
  assert.doesNotMatch(agents, /"harness": "codex"/);
});
