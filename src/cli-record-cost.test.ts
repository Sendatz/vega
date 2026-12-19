import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';
import { appendModelRunSample, economicsSamplesPath } from './core/economics-store.js';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';

async function setup(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-record-cost-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(repo, { recursive: true });
  initCommittedGitRepo(repo, { 'sample.js': 'export const value = 1;\n' }, 'initial');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: repo, encoding: 'utf8',
  }).trim();
  const repoId = basename(dirname(resolveRepoStateDir(commonDir, env)));
  const ledger = economicsSamplesPath(resolveCacheRoot(env), repoId);
  await appendModelRunSample(ledger, {
    runId: 'run-a', jobId: 'job-a', attempt: 2, targetId: 'target-a', model: 'model-a', passed: true,
    timestamp: '2026-12-01T00:00:00.000Z',
  });
  const agents = (...args: string[]) => runCliInProcess(
    ['--cwd', repo, '--home', home, 'agents', ...args], { cwd: repo, env, timeoutMs: 60_000 });
  return { root, repo, home, ledger, agents };
}

test('agents record-cost records and replays measured zero without appending', async (t) => {
  const { agents, ledger } = await setup(t);
  const command = ['record-cost', '--run-id', 'run-a', '--job-id', 'job-a', '--attempt', '2', '--cost-usd', '0'];
  const recorded = await agents(...command, '--json');
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.deepEqual(JSON.parse(recorded.stdout) as unknown, {
    status: 'recorded', runId: 'run-a', jobId: 'job-a', attempt: 2, costUsd: 0,
  });
  const bytes = readFileSync(ledger);
  const unchanged = await agents(...command, '--json');
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.deepEqual(JSON.parse(unchanged.stdout) as unknown, {
    status: 'unchanged', runId: 'run-a', jobId: 'job-a', attempt: 2, costUsd: 0,
  });
  assert.deepEqual(readFileSync(ledger), bytes);
  const text = await agents(...command);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Unchanged.*run-a.*job-a.*2.*0/);
});

test('agents record-cost rejects invalid options and operands without changing the ledger', async (t) => {
  const { agents, ledger, root } = await setup(t);
  const before = readFileSync(ledger);
  const filesBefore = readdirSync(root, { recursive: true }).sort();
  const invalid = [
    ['record-cost', '--run-id', 'run-a', '--run-id', 'run-a', '--job-id', 'job-a', '--attempt', '2', '--cost-usd', '1'],
    ['--run-id', 'run-a', 'record-cost', '--run-id', 'run-a', '--job-id', 'job-a', '--attempt', '2', '--cost-usd', '1'],
    ['record-cost', '--job-id', 'job-a', '--run-id', 'run-a', '--attempt', '2', '--cost-usd', '1', '--job-id', 'job-a'],
    ['record-cost', '--run-id', 'run-a', '--job-id', 'job-a', '--attempt', '2', '--attempt', '2', '--cost-usd', '1'],
    ['record-cost', '--run-id', 'run-a', '--job-id', 'job-a', '--attempt', '2', '--cost-usd', '1', '--cost-usd', '1'],
    ['record-cost', '--run-id', 'run-a', '--job-id', 'job-a', '--attempt', '2', '--cost-usd', '1e-2'],
    ['record-cost', '--run-id', 'run-a', '--job-id', 'job-a', '--attempt', '9', '--cost-usd', '1'],
    ['record-cost', '--run-id', 'run-a', '--job-id', 'job-a', '--attempt', '2', '--cost-usd', '1', 'extra'],
    ['record-cost', '--run-id', 'run-a', '--job-id', 'job-a', '--attempt', '2', '--cost-usd', '1', '--recommend'],
    ['record-cost', '--run-id', 'run-a', '--job-id', 'job-a', '--attempt', '2', '--cost-usd', '1', '--samples', 'samples.json'],
    ['record-cost', '--run-id', 'run-a', '--job-id', 'job-a', '--attempt', '2', '--cost-usd', '1', '--input', 'input.json'],
    ['--recommend', 'record-cost', '--run-id', 'run-a', '--job-id', 'job-a', '--attempt', '2', '--cost-usd', '1'],
    ['--input', 'input.json', 'record-cost', '--run-id', 'run-a', '--job-id', 'job-a', '--attempt', '2', '--cost-usd', '1'],
    ['economics', '--run-id', 'run-a'],
    ['--run-id', 'run-a', 'economics'],
    ['record-cost'],
  ];
  for (const args of invalid) {
    const result = await agents(...args, '--json');
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '', args.join(' '));
    assert.ok(result.stderr.length > 0, args.join(' '));
    assert.deepEqual(readFileSync(ledger), before, args.join(' '));
  }
  const beforeAction = await agents('--run-id', 'run-a', 'record-cost', '--job-id', 'job-a', '--attempt', '2', '--cost-usd', '1', '--json');
  assert.equal(beforeAction.status, 0, beforeAction.stderr);
  assert.deepEqual(JSON.parse(beforeAction.stdout) as unknown, {
    status: 'recorded', runId: 'run-a', jobId: 'job-a', attempt: 2, costUsd: 1,
  });
  assert.notDeepEqual(readFileSync(ledger), before);
  assert.deepEqual(readdirSync(root, { recursive: true }).sort(), filesBefore);
});

test('agents record-cost rejects conflicting costs without appending', async (t) => {
  const { agents, ledger } = await setup(t);
  const command = ['record-cost', '--run-id', 'run-a', '--job-id', 'job-a', '--attempt', '2'];
  const first = await agents(...command, '--cost-usd', '1');
  assert.equal(first.status, 0, first.stderr);
  const beforeConflict = readFileSync(ledger);
  const conflict = await agents(...command, '--cost-usd', '2');
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /already has a different cost/);
  assert.deepEqual(readFileSync(ledger), beforeConflict);
});
