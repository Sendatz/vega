import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke } from './cli-pure.test.fixture.js';
import { acquireLock, releaseLock } from './core/lock.js';

test('init dry-run plans onboarding without modifying home or repository', async (t) => {
  const { cwd, home, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const result = await invoke('init', '--cwd', cwd, '--home', home, '--dry-run', '--json');
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /"dryRun": true/);
  assert.match(result.stdout, /"implement": "claude"/);
  assert.match(result.stdout, /"review": "codex"/);
  assert.deepEqual(readdirSync(home).sort(), ['.claude', '.codex']);
  assert.equal(git('status', '--porcelain').toString(), '');
});

test('config set pstack off persists the mode under the selected home', async (t) => {
  const { cwd, home } = fixture(t);
  const args = ['--cwd', cwd, '--home', home, '--json'];
  const result = await invoke('config', 'set', 'pstack', 'off', ...args);
  assert.equal(result.code, 0, result.stderr);
  const shown = await invoke('config', 'show', ...args);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /"mode": "off"/);
});

test('trust approval follows the exact repository config hash', async (t) => {
  const { cwd, home } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const path = join(cwd, '.svega.json');
  writeFileSync(path, JSON.stringify({ tests: { unit: { command: 'exit 0' } } }));
  const before = await invoke('trust', 'status', ...options);
  assert.equal(before.code, 0, before.stderr);
  assert.match(before.stdout, /"status": "untrusted"/);
  const approved = await invoke('trust', 'approve', ...options);
  assert.equal(approved.code, 0, approved.stderr);
  assert.match(approved.stdout, /"status": "trusted"/);
  writeFileSync(path, JSON.stringify({ tests: { unit: { command: 'exit 1' } } }));
  const changed = await invoke('trust', 'status', ...options);
  assert.equal(changed.code, 0, changed.stderr);
  assert.match(changed.stdout, /"status": "changed"/);
});

test('routing commands persist role assignments and plan single and batch dispatch', async (t) => {
  const { cwd, home, root } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const agents = await invoke('agents', 'set-role', 'review', 'claude', ...options);
  assert.equal(agents.code, 0, agents.stderr);
  const route = await invoke('route', '--role', 'review', ...options);
  assert.equal(route.code, 0, route.stderr);
  assert.match(route.stdout, /"harness": "claude"/);
  const manifest = join(root, 'jobs.json');
  writeFileSync(manifest, JSON.stringify([{ id: 'sample', role: 'implement', prompt: 'Inspect the project' }]));
  const batch = await invoke('batch', manifest, '--dry-run', ...options);
  assert.equal(batch.code, 0, batch.stderr);
  assert.match(batch.stdout, /"id": "sample"/);
  const single = await invoke('run', 'Inspect the project', '--target', 'codex', '--dry-run', ...options);
  assert.equal(single.code, 0, single.stderr);
  assert.match(single.stdout, /"harness": "codex"/);
});

test('scope and extension commands store project configuration outside the worktree', async (t) => {
  const { cwd, home, git } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const scoped = await invoke('scope', 'add-dir', cwd, ...options);
  assert.equal(scoped.code, 0, scoped.stderr);
  assert.match(scoped.stdout, /"includeDirs": \[/);
  const extended = await invoke('extend', 'add-workflow', 'verify-local', '--command', 'printf ok', '--stage', 'pre-pr', ...options);
  assert.equal(extended.code, 0, extended.stderr);
  const listed = await invoke('extend', 'list', ...options);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /"id": "verify-local"/);
  assert.equal(git('status', '--porcelain').toString(), '');
});

test('global options and help work for a resolver with its own flags', async (t) => {
  const { cwd, home } = fixture(t);
  const help = await invoke('--json', 'config', '--help');
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /add-resolver/);
  const result = await invoke('config', 'add-resolver', 'example', '--command', 'node', '--version', '--cwd', cwd, '--home', home, '--json');
  assert.equal(result.code, 0, result.stderr);
  const values: unknown = JSON.parse(readFileSync(join(home, '.config/svega/config.json'), 'utf8'));
  assert.deepEqual(values, {
    version: 1, pstack: { mode: 'auto' }, policyPreset: 'standard',
    packResolvers: [{ scheme: 'example', command: ['node', '--version'] }],
  });
});

test('concurrent config writers receive a retryable lock error', async (t) => {
  const { cwd, home } = fixture(t);
  const dir = join(home, '.config/svega');
  const lock = await acquireLock(join(dir, 'locks'), 'cli-config');
  const options = ['--cwd', cwd, '--home', home, '--json'];
  try {
    const blocked = await invoke('config', 'set', 'pstack', 'off', ...options);
    assert.equal(blocked.code, 1, blocked.stdout);
    assert.match(blocked.stderr, /lock/i);
    assert.deepEqual(readdirSync(dir), ['locks']);
  } finally {
    await releaseLock(lock);
  }
  assert.equal((await invoke('config', 'set', 'pstack', 'off', ...options)).code, 0);
});
