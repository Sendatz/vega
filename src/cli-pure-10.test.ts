import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { cliVersion } from './cli-main.js';
import { fixture, invoke } from './cli-ext.test.fixture.js';
import { runCliInProcess } from './cli-test-runner.test.fixture.js';

test('convergent upgrade: mixed auto + manual applies auto unit, retains manual finding, exits 1, and never claims clean', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  git('remote', 'add', 'origin', 'https://github.com/acme/mixed.git');

  mkdirSync(join(home, '.claude'));
  assert.equal((await invoke('init', '--cwd', cwd, '--home', home)).code, 0);
  const configPath = join(home, '.config', 'svega', 'config.json');
  const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
  writeFileSync(configPath, JSON.stringify({ ...cfg, lastInitVersion: '0.1.0' }, null, 2) + '\n');

  const packDir = join(root, 'tampered-mixed');
  mkdirSync(packDir, { recursive: true });
  const manifestPath = join(packDir, 'svega-pack.json');
  writeFileSync(manifestPath, JSON.stringify({
    version: 1,
    id: 'tampered-mixed',
    name: 'Mixed Pack',
    scope: 'project',
    match: { repos: ['acme/mixed'] },
  }, null, 2) + '\n');
  assert.equal((await invoke('pack', 'register', packDir, '--cwd', cwd, '--home', home)).code, 0);
  writeFileSync(manifestPath, JSON.stringify({
    version: 1,
    id: 'tampered-mixed',
    name: 'Tampered Mixed Pack',
    scope: 'project',
    match: { repos: ['acme/mixed'] },
  }, null, 2) + '\n');

  const applyRes = await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home);
  assert.equal(applyRes.code, 1);
  assert.doesNotMatch(applyRes.stdout, /Nothing to upgrade|Vega is up to date/);
  assert.match(applyRes.stdout, /Applied:/);
  assert.match(applyRes.stdout, /Remaining manual items:/);
  assert.match(applyRes.stdout, /pack-pin-mismatch/);
  assert.match(applyRes.stdout, /svega pack sync --update-all-checksums/);

  const updatedCfg = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(updatedCfg.lastInitVersion, cliVersion());
});

test('install can preview, install, and remove a native safety hook', async (t) => {
  const { cwd, home } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const preview = await invoke('install', '--harness', 'claude', '--dry-run', ...options);
  assert.equal(preview.code, 0, preview.stderr);
  assert.deepEqual(readdirSync(home), []);
  const installed = await invoke('install', '--harness', 'claude', ...options);
  assert.equal(installed.code, 0, installed.stderr);
  assert.match(installed.stdout, /"hookInstalled": true/);
  const command = await runCliInProcess(['hook', 'claude', ...options], {
    input: JSON.stringify({ cwd, tool_name: 'Bash', tool_input: { command: 'git push --force' } }),
  });
  assert.equal(command.status, 2, command.stderr);
  assert.match(command.stdout, /"action": "block"/);
  const removed = await invoke('install', '--harness', 'claude', '--uninstall', ...options);
  assert.equal(removed.code, 0, removed.stderr);
  assert.match(removed.stdout, /"hookInstalled": false/);
  const orchestration = await invoke('orchestrators', 'snippet', 'git-worktree', ...options);
  assert.equal(orchestration.code, 0, orchestration.stderr);
  assert.match(orchestration.stdout, /svega check/);
});
