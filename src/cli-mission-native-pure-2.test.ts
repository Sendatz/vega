import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { hermeticGitEnv, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { tryExecGitSyncInProcess } from './core/git.js';
import type { PreparedMissionRun } from './runners/mission.js';

test('native mission gate returns one structured built-in unit run', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'svega-native-mission-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  const cacheRoot = join(root, 'cache');
  const marker = join(root, 'executions.txt');
  mkdirSync(cwd);
  mkdirSync(home);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const git = (...args: string[]) => {
    const env = { ...process.env, ...hermeticGitEnv };
    const fast = tryExecGitSyncInProcess(cwd, args, env);
    return fast !== undefined ? Buffer.from(fast, 'utf8') : execFileSync('git', args, { cwd, env, stdio: 'pipe' });
  };
  git('init', '-q');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ type: 'commonjs' }));
  writeFileSync(join(cwd, 'native.test.cjs'), `const assert = require('node:assert/strict');
const { appendFileSync } = require('node:fs');
const { test } = require('node:test');
test('native mission test', () => {
  appendFileSync(${JSON.stringify(marker)}, 'ran\\n');
  assert.equal(2 + 2, 4);
});
`);
  git('add', 'package.json', 'native.test.cjs');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add native unit test');
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const env = {
    ...hermeticGitEnv,
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
    SVEGA_CACHE_DIR: cacheRoot,
  };
  const invoke = (...args: string[]) => runCliInProcess(args, { cwd, env });
  const prepared = await invoke('mission', 'prepare', '--prompt', 'Verify native tests', '--test-mode', 'unit', ...options);
  assert.equal(prepared.code, 0, prepared.stderr || prepared.stdout);
  const plan: PreparedMissionRun = JSON.parse(prepared.stdout);
  const job = plan.jobs[0];
  assert.ok(job);
  const gate = await invoke('mission', 'gate', plan.runId, job.jobId, ...options);
  assert.equal(gate.code, 0, gate.stderr || gate.stdout);
  assert.match(gate.stdout, /"status": "pass"/);
  assert.match(gate.stdout, /"stdout": "TAP version 13\\n/);
  assert.equal((gate.stdout.match(/ok 1 - native mission test/g) ?? []).length, 1);
  assert.doesNotMatch(gate.stdout, /node --test[^\n]*native\.test\.cjs\n.*ok 1 - native mission test/s);
  assert.equal(readFileSync(marker, 'utf8'), 'ran\n');
});

test('native mission gate uses selected home and cache without an explicit cache', async (t) => {
  const { marker, selectedHome, result } = await runNativeMissionEnvironment(t, false);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), {
    home: selectedHome,
    cache: join(selectedHome, '.cache', 'svega'),
  });
});

test('native mission gate preserves an explicit cache with the selected home', async (t) => {
  const { marker, selectedHome, explicitCache, result } = await runNativeMissionEnvironment(t, true);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), {
    home: selectedHome,
    cache: explicitCache,
  });
});

async function runNativeMissionEnvironment(t: import('node:test').TestContext, explicitCacheEnabled: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'svega-native-mission-env-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const selectedHome = join(root, 'selected-home');
  const ambientHome = join(root, 'ambient-home');
  const explicitCache = join(root, 'explicit-cache');
  const marker = join(root, 'environment.json');
  mkdirSync(cwd);
  mkdirSync(selectedHome);
  mkdirSync(ambientHome);
  mkdirSync(join(selectedHome, '.claude'));
  mkdirSync(join(selectedHome, '.codex'));
  const git = (...args: string[]) => {
    const env = { ...process.env, ...hermeticGitEnv };
    const fast = tryExecGitSyncInProcess(cwd, args, env);
    return fast !== undefined ? Buffer.from(fast, 'utf8') : execFileSync('git', args, { cwd, env, stdio: 'pipe' });
  };
  git('init', '-q');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ type: 'commonjs' }));
  writeFileSync(join(cwd, 'native.test.cjs'), `const { writeFileSync } = require('node:fs');
const { test } = require('node:test');
test('native mission environment', () => {
  writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ home: process.env.HOME, cache: process.env.SVEGA_CACHE_DIR }));
});
`);
  git('add', 'package.json', 'native.test.cjs');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add native environment test');
  const options = ['--cwd', cwd, '--home', selectedHome, '--json'];
  const env = {
    ...hermeticGitEnv,
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
    HOME: ambientHome,
    ...(explicitCacheEnabled ? { SVEGA_CACHE_DIR: explicitCache } : {}),
  };
  const invoke = (...args: string[]) => runCliInProcess(args, { cwd, env });
  const prepared = await invoke('mission', 'prepare', '--prompt', 'Verify native environment', '--test-mode', 'unit', ...options);
  assert.equal(prepared.code, 0, prepared.stderr || prepared.stdout);
  const plan: PreparedMissionRun = JSON.parse(prepared.stdout);
  const job = plan.jobs[0];
  assert.ok(job);
  const result = await invoke('mission', 'gate', plan.runId, job.jobId, ...options);
  return { marker, selectedHome, explicitCache, result };
}
