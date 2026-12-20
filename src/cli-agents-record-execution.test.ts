import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { initCommittedGitRepo, runCliInProcess, type CliRunResult } from './cli-test-runner.test.fixture.js';
import { resolveRepoStateDir } from './core/cache.js';
import { economicsSamplesPath } from './core/economics-store.js';
import { executionCostsPath } from './core/execution-path.js';

const record = {
  runId: 'run', jobId: 'job', attempt: 0, phase: 'implementation', executionId: 'exec', source: 'marker-source',
  durationMs: 10, model: { observed: 'model-a', harness: 'claude' }, charge: { kind: 'measured', usd: 0.25 },
};

function setup(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega record é ')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const cacheRoot = join(root, 'cache');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: cacheRoot,
  };
  const init = (...segments: string[]) => {
    const repo = join(root, ...segments);
    initCommittedGitRepo(repo, {});
    return repo;
  };
  const repo = init('one', 'repo');
  const agents = async (cwd: string, args: readonly string[], runEnv: NodeJS.ProcessEnv = env) => runCliInProcess(
    ['agents', ...args, '--cwd', cwd, '--home', home], { cwd, env: runEnv });
  const storePath = (owner: string) => {
    const repoId = basename(dirname(resolveRepoStateDir(join(owner, '.git'), env)));
    return executionCostsPath(cacheRoot, repoId);
  };
  const input = (content: string, name = 'observation é.json', dir = repo) => {
    writeFileSync(join(dir, name), content);
    return name;
  };
  const save = async (value: unknown, cwd = repo) => {
    const file = input(JSON.stringify(value), 'observation é.json', cwd);
    const result = await agents(cwd, ['record-execution', file, '--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    return JSON.parse(result.stdout) as unknown;
  };
  const stored = (owner = repo) => JSON.parse(readFileSync(storePath(owner), 'utf8')) as unknown;
  const executions = async (cwd: string) => {
    const result = await agents(cwd, ['executions', '--json']);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as unknown;
  };
  return { root, home, cacheRoot, env, init, repo, agents, storePath, input, save, stored, executions };
}

function fails(result: CliRunResult, message: RegExp, label: string): void {
  assert.equal(result.status, 1, label);
  assert.equal(result.stdout, '', label);
  assert.match(result.stderr, message, label);
  assert.doesNotMatch(result.stderr, /marker-source/, label);
}

test('record-execution saves one observation that agents executions reads back', async (t) => {
  const { home, cacheRoot, env, repo, agents, input, stored, executions } = setup(t);
  const config = join(home, '.config', 'svega');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'agents.json'), '{ broken');
  const samples = economicsSamplesPath(cacheRoot, basename(dirname(resolveRepoStateDir(join(repo, '.git'), env))));
  mkdirSync(dirname(samples), { recursive: true });
  writeFileSync(samples, 'sample history\n');
  mkdirSync(join(repo, 'nested dir'));
  input(JSON.stringify(record), 'relative é.json', join(repo, 'nested dir'));

  const result = await agents(join(repo, 'nested dir'), ['record-execution', 'relative é.json']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'Execution cost recorded\n');
  assert.deepEqual(stored(), [record]);
  assert.deepEqual(await executions(repo), { phases: [{
    phase: 'implementation', executions: 1, durationMs: 10, measuredCount: 1, measuredUsd: 0.25,
    estimatedCount: 0, estimatedUsd: null, missingCount: 0, totalMeasuredUsd: 0.25,
  }] });
  assert.equal(readFileSync(samples, 'utf8'), 'sample history\n');
  assert.equal(readFileSync(join(config, 'agents.json'), 'utf8'), '{ broken');
});

test('record-execution replays without rewriting and refuses a conflicting identity', async (t) => {
  const { repo, agents, input, save, storePath, stored } = setup(t);
  assert.deepEqual(await save(record), { status: 'recorded' });
  const before = { content: readFileSync(storePath(repo), 'utf8'), inode: statSync(storePath(repo)).ino };

  assert.deepEqual(await save(record), { status: 'unchanged' });
  const replay = await agents(repo, ['record-execution', input(JSON.stringify(record))]);
  assert.equal(replay.stdout, 'Execution cost already recorded\n');

  for (const change of [{ charge: { kind: 'measured', usd: 0.5 } }, { durationMs: 11 }, { source: 'marker-source-2' }]) {
    const file = input(JSON.stringify({ ...record, ...change }));
    fails(await agents(repo, ['record-execution', file]), /conflicts with a recorded observation/, JSON.stringify(change));
  }
  assert.equal(readFileSync(storePath(repo), 'utf8'), before.content);
  assert.equal(statSync(storePath(repo)).ino, before.inode);
  assert.deepEqual(stored(), [record]);
});

test('record-execution keeps each phase and retry, including CI without a model or prior review', async (t) => {
  const { save, stored } = setup(t);
  const ci = {
    ...record, phase: 'ci',
    model: { missing: 'the CI job runs no model' }, charge: { kind: 'missing', reason: 'not reported' },
  };
  const rows = [ci, record, { ...record, attempt: 1 }, { ...record, executionId: 'exec-2' }];
  for (const row of rows) assert.deepEqual(await save(row), { status: 'recorded' });
  assert.deepEqual(stored(), rows);
});
