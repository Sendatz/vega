import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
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
  const executable = fileURLToPath(new URL('./cli.js', import.meta.url));
  const env = {
    PATH: `${dirname(process.execPath)}${process.env.PATH === undefined ? '' : `:${process.env.PATH}`}`,
    SVEGA_CACHE_DIR: cacheRoot,
  };
  const invoke = (...args: string[]) => {
    const result = spawnSync(process.execPath, [executable, ...args], { cwd, encoding: 'utf8', env });
    return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  };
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

test('mission gate preserves the missing JavaScript integration diagnostic', async (t) => {
  const result = await runMissingMissionTest(t, 'integration', true);
  assert.equal(result.code, 1);
  const report = JSON.parse(result.stdout) as { readonly checks: readonly {
    readonly id: string; readonly exitCode?: number; readonly stdout?: string; readonly stderr?: string;
  }[] };
  const check = report.checks.find(({ id }) => id === 'test');
  assert.ok(check);
  assert.equal(check.exitCode, 1);
  assert.equal(check.stdout, '');
  assert.match(check.stderr ?? '', /No test command for mode "integration"/);
});

test('mission gate preserves the missing generic unit diagnostic', async (t) => {
  const result = await runMissingMissionTest(t, 'unit', false);
  assert.equal(result.code, 1);
  const report = JSON.parse(result.stdout) as { readonly checks: readonly {
    readonly id: string; readonly exitCode?: number; readonly stdout?: string; readonly stderr?: string;
  }[] };
  const check = report.checks.find(({ id }) => id === 'test');
  assert.ok(check);
  assert.equal(check.exitCode, 1);
  assert.equal(check.stdout, '');
  assert.match(check.stderr ?? '', /No test command for mode "unit"/);
});

async function runMissingMissionTest(t: import('node:test').TestContext, mode: 'integration' | 'unit', javascript: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'svega-missing-mission-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(cwd);
  mkdirSync(home);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q');
  if (javascript) writeFileSync(join(cwd, 'package.json'), JSON.stringify({ type: 'commonjs' }));
  else writeFileSync(join(cwd, 'README.md'), 'Generic fixture.\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Prepare missing test fixture');
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const executable = fileURLToPath(new URL('./cli.js', import.meta.url));
  const env = {
    PATH: `${dirname(process.execPath)}${process.env.PATH === undefined ? '' : `:${process.env.PATH}`}`,
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const invoke = (...args: string[]) => {
    const result = spawnSync(process.execPath, [executable, ...args], { cwd, encoding: 'utf8', env });
    return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  };
  const prepared = await invoke('mission', 'prepare', '--prompt', 'Verify missing tests', '--test-mode', mode, ...options);
  assert.equal(prepared.code, 0, prepared.stderr || prepared.stdout);
  const plan: PreparedMissionRun = JSON.parse(prepared.stdout);
  const job = plan.jobs[0];
  assert.ok(job);
  return invoke('mission', 'gate', plan.runId, job.jobId, ...options);
}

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
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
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
  const executable = fileURLToPath(new URL('./cli.js', import.meta.url));
  const env = {
    PATH: `${dirname(process.execPath)}${process.env.PATH === undefined ? '' : `:${process.env.PATH}`}`,
    HOME: ambientHome,
    ...(explicitCacheEnabled ? { SVEGA_CACHE_DIR: explicitCache } : {}),
  };
  const invoke = (...args: string[]) => {
    const result = spawnSync(process.execPath, [executable, ...args], { cwd, encoding: 'utf8', env });
    return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  };
  const prepared = await invoke('mission', 'prepare', '--prompt', 'Verify native environment', '--test-mode', 'unit', ...options);
  assert.equal(prepared.code, 0, prepared.stderr || prepared.stdout);
  const plan: PreparedMissionRun = JSON.parse(prepared.stdout);
  const job = plan.jobs[0];
  assert.ok(job);
  const result = await invoke('mission', 'gate', plan.runId, job.jobId, ...options);
  return { marker, selectedHome, explicitCache, result };
}

test('native mission gate launches the unit run once with mission process limits', async (t) => {
  const { options, invoke, launches } = recordedNativeFixture(t);
  const prepared = invoke('mission', 'prepare', '--prompt', 'Verify native limits', '--test-mode', 'unit', ...options);
  assert.equal(prepared.code, 0, prepared.stderr || prepared.stdout);
  const plan: PreparedMissionRun = JSON.parse(prepared.stdout);
  const job = plan.jobs[0];
  assert.ok(job);
  const gate = invoke('mission', 'gate', plan.runId, job.jobId, ...options);
  assert.equal(gate.code, 0, gate.stderr || gate.stdout);
  assert.deepEqual(launches(), [{ timeout: 1_800_000, maxBuffer: 4 * 1024 * 1024, killSignal: 'SIGKILL' }]);
});

test('ordinary unit run keeps its default process limits', (t) => {
  const { options, invoke, launches } = recordedNativeFixture(t);
  const result = invoke('test', '--mode', 'unit', ...options);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.deepEqual(launches(), [{ timeout: null, maxBuffer: 16 * 1024 * 1024, killSignal: null }]);
});

function recordedNativeFixture(t: import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'svega-native-limits-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  const log = join(root, 'launches.jsonl');
  const recorder = join(root, 'record.mjs');
  mkdirSync(cwd);
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.codex'));
  writeFileSync(recorder, `import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
const original = childProcess.execFile;
const record = (args, options) => {
  if (!Array.isArray(args) || !args.includes('--test')) return;
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({
    timeout: options?.timeout ?? null, maxBuffer: options?.maxBuffer ?? null, killSignal: options?.killSignal ?? null,
  }) + '\\n');
};
childProcess.execFile = (file, args, options, ...rest) => {
  record(args, options);
  return original(file, args, options, ...rest);
};
childProcess.execFile[promisify.custom] = (file, args, options) => {
  record(args, options);
  return original[promisify.custom](file, args, options);
};
syncBuiltinESMExports();
`);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ type: 'commonjs' }));
  writeFileSync(join(cwd, 'native.test.cjs'), "require('node:test').test('native mission limits', () => {});\n");
  git('add', 'package.json', 'native.test.cjs');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add native limits test');
  const executable = fileURLToPath(new URL('./cli.js', import.meta.url));
  const env = {
    PATH: `${dirname(process.execPath)}${process.env.PATH === undefined ? '' : `:${process.env.PATH}`}`,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const invoke = (...args: string[]) => {
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(recorder).href, executable, ...args],
      { cwd, encoding: 'utf8', env });
    return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  };
  const launches = (): unknown[] => readFileSync(log, 'utf8').trim().split('\n').map((line): unknown => JSON.parse(line));
  return { options: ['--cwd', cwd, '--home', home, '--json'], invoke, launches };
}
