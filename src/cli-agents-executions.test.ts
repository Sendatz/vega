import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { resolveRepoStateDir } from './core/cache.js';
import { tryExecGitSyncInProcess } from './core/git.js';
import type { ExecutionCost } from './core/execution-cost.js';
import { executionCostsPath } from './core/execution-path.js';

const header = 'phase\texecutions\tduration (ms)\tmeasured\tmeasured (USD)\testimated\testimated (USD)\tmissing\ttotal measured (USD)';

function row(executionId: string, phase: ExecutionCost['phase'], charge: ExecutionCost['charge']): ExecutionCost {
  return {
    runId: 'run', jobId: 'job', attempt: 0, phase, executionId, source: 'harness', durationMs: 10,
    model: { missing: 'not reported' }, charge,
  };
}

const mixed: readonly ExecutionCost[] = [
  row('d', 'ci', { kind: 'missing', reason: 'not reported' }),
  row('b', 'verification', { kind: 'estimated', usd: 0.25 }),
  row('a', 'implementation', { kind: 'measured', usd: 0 }),
  row('c', 'review', { kind: 'measured', usd: 0.00001 }),
];

const empty = {
  executions: 1, durationMs: 10, measuredCount: 0, measuredUsd: null, estimatedCount: 0, estimatedUsd: null,
  missingCount: 0, totalMeasuredUsd: null,
};

const phases = [
  { ...empty, phase: 'implementation', measuredCount: 1, measuredUsd: 0, totalMeasuredUsd: 0 },
  { ...empty, phase: 'verification', estimatedCount: 1, estimatedUsd: 0.25 },
  { ...empty, phase: 'review', measuredCount: 1, measuredUsd: 0.00001, totalMeasuredUsd: 0.00001 },
  { ...empty, phase: 'ci', missingCount: 1 },
];

function setup(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega executions é ')));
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
  const git = (cwd: string, ...args: string[]) => {
    if (tryExecGitSyncInProcess(cwd, args, env) === undefined) {
      execFileSync('git', args, { cwd, env, stdio: 'ignore' });
    }
  };
  const init = (...segments: string[]) => {
    const repo = join(root, ...segments);
    initCommittedGitRepo(repo, {});
    return repo;
  };
  const repo = init('one', 'repo');
  const executions = async (cwd: string, ...args: string[]) => runCliInProcess(
    ['agents', 'executions', ...args, '--cwd', cwd, '--home', home], { cwd, env });
  const storePath = (owner: string) => {
    const repoId = basename(dirname(resolveRepoStateDir(join(owner, '.git'), env)));
    return executionCostsPath(cacheRoot, repoId);
  };
  const store = (owner: string, content: string) => {
    const path = storePath(owner);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    return path;
  };
  const report = async (cwd: string) => {
    const result = await executions(cwd, '--json');
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as unknown;
  };
  return { root, home, cacheRoot, env, git, init, repo, executions, store, report };
}

const snapshot = (dir: string) => readdirSync(dir, { recursive: true, encoding: 'utf8' }).toSorted();

test('agents executions reports empty history without creating any state', async (t) => {
  const { home, cacheRoot, repo, executions, report } = setup(t);
  assert.deepEqual(await report(repo), { phases: [] });
  const human = await executions(repo);
  assert.equal(human.status, 0, human.stderr);
  assert.equal(human.stdout, 'No execution costs recorded for this repository\n');
  assert.equal(existsSync(cacheRoot), false);
  assert.equal(existsSync(home), false);
});

test('agents executions keeps measured, estimated and missing charges apart by phase', async (t) => {
  const { home, cacheRoot, repo, executions, store, report } = setup(t);
  const content = JSON.stringify(mixed);
  const path = store(repo, content);
  const before = snapshot(cacheRoot);

  assert.deepEqual(await report(repo), { phases });
  const human = await executions(repo);
  assert.equal(human.status, 0, human.stderr);
  assert.equal(human.stdout, [
    header,
    'implementation\t1\t10\t1\t0.0000\t0\tmissing\t0\t0.0000',
    'verification\t1\t10\t0\tmissing\t1\t0.2500\t0\tmissing',
    'review\t1\t10\t1\t<0.0001\t0\tmissing\t0\t<0.0001',
    'ci\t1\t10\t0\tmissing\t0\tmissing\t1\tmissing',
    '',
  ].join('\n'));

  assert.equal(readFileSync(path, 'utf8'), content);
  assert.deepEqual(snapshot(cacheRoot), before);
  assert.equal(existsSync(home), false);
});

test('agents executions ignores agent routing', async (t) => {
  const { home, repo, store, report } = setup(t);
  mkdirSync(join(home, '.config', 'svega'), { recursive: true });
  writeFileSync(join(home, '.config', 'svega', 'agents.json'), '{ broken');
  store(repo, JSON.stringify(mixed));
  assert.deepEqual(await report(repo), { phases });
});

test('agents executions isolates repositories and shares history with linked worktrees', async (t) => {
  const { root, repo, init, git, store, report } = setup(t);
  const sibling = init('two', 'repo');
  store(repo, JSON.stringify(mixed));
  assert.deepEqual(await report(sibling), { phases: [] });

  const linked = join(root, 'linked é tree');
  git(repo, 'worktree', 'add', '--detach', linked);
  assert.deepEqual(await report(linked), { phases });
});

test('agents executions fails on a malformed store without rewriting it', async (t) => {
  const { cacheRoot, repo, executions, store } = setup(t);
  for (const content of ['{ broken', '{}', JSON.stringify([{ ...mixed[0], durationMs: '10' }]),
    JSON.stringify([mixed[0], mixed[0]])]) {
    const path = store(repo, content);
    const before = snapshot(cacheRoot);
    for (const args of [[], ['--json']]) {
      const result = await executions(repo, ...args);
      assert.equal(result.status, 1, content);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /Invalid execution cost/);
    }
    assert.equal(readFileSync(path, 'utf8'), content);
    assert.deepEqual(snapshot(cacheRoot), before);
  }
});

test('agents executions rejects arguments it does not take', async (t) => {
  const { home, cacheRoot, repo, executions } = setup(t);
  for (const [args, message] of [
    [['extra'], /agents executions takes no other arguments/],
    [['--samples', 'samples.json'], /agents executions does not accept --samples/],
    [['--samples='], /agents executions does not accept --samples/],
    [['--recommend'], /agents executions does not accept --recommend/],
    [['--input', 'input.json'], /Unknown option '--input'/],
  ] as const) {
    const result = await executions(repo, ...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
  }
  assert.equal(existsSync(cacheRoot), false);
  assert.equal(existsSync(home), false);
});
