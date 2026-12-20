import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test, { after, before } from 'node:test';
import { initCommittedGitRepo, runCliInProcess, type CliRunResult } from './cli-test-runner.test.fixture.js';
import { resolveRepoStateDir } from './core/cache.js';
import { executionCostsPath } from './core/execution-path.js';
import { tryExecGitSyncInProcess } from './core/git.js';

const record = {
  runId: 'run', jobId: 'job', attempt: 0, phase: 'implementation', executionId: 'exec', source: 'marker-source',
  durationMs: 10, model: { observed: 'model-a', harness: 'claude' }, charge: { kind: 'measured', usd: 0.25 },
};

let sharedRoot = '';
let sharedRepo = '';

before(() => {
  sharedRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega record val ro é ')));
  sharedRepo = join(sharedRoot, 'one', 'repo');
  initCommittedGitRepo(sharedRepo, {});
});

after(() => {
  if (sharedRoot) rmSync(sharedRoot, { recursive: true, force: true });
});

function setup(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega record val é ')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const cacheRoot = join(root, 'cache');
  const inputRoot = join(root, 'inputs');
  mkdirSync(inputRoot, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: cacheRoot,
  };
  const agents = async (cwd: string, args: readonly string[], runEnv: NodeJS.ProcessEnv = env) => runCliInProcess(
    ['agents', ...args, '--cwd', cwd, '--home', home], { cwd, env: runEnv });
  const input = (content: string, name = 'observation é.json') => {
    const target = join(inputRoot, name);
    writeFileSync(target, content);
    return target;
  };
  return { cacheRoot, env, repo: sharedRepo, agents, input };
}

function fails(result: CliRunResult, message: RegExp, label: string): void {
  assert.equal(result.status, 1, label);
  assert.equal(result.stdout, '', label);
  assert.match(result.stderr, message, label);
  assert.doesNotMatch(result.stderr, /marker-source/, label);
}

test('record-execution rejects a bad record before writing any execution state', async (t) => {
  const { cacheRoot, repo, agents, input } = setup(t);
  const valid = JSON.stringify(record);
  for (const [label, content] of [
    ['model alias', JSON.stringify({ ...record, model: { observed: 'sonnet', harness: 'claude' } })],
    ['harness alias', JSON.stringify({ ...record, model: { observed: 'model-a', harness: 'claude-cli' } })],
    ['duplicate member', valid.replace('"usd":0.25', '"usd":9,"usd":0.25')],
    ['array', `[${valid}]`],
    ['two records', `${valid}\n${valid}`],
    ['empty file', ''],
  ] as const) {
    fails(await agents(repo, ['record-execution', input(content), '--json']), /Invalid execution cost/, label);
  }
  assert.equal(existsSync(cacheRoot), false);
});

test('record-execution rejects invalid arguments before writing any execution state', async (t) => {
  const { cacheRoot, repo, agents, input } = setup(t);
  const file = input(JSON.stringify(record));
  for (const [args, message] of [
    [[], /Execution record file is required/],
    [[''], /Execution record file is required/],
    [['  '], /Execution record file is required/],
    [['absent.json'], /ENOENT/],
    [['.'], /EISDIR/],
    [[file, file], /agents record-execution takes exactly one file/],
    [[file, '--samples', 'samples.json'], /agents record-execution does not accept --samples/],
    [[file, '--samples='], /agents record-execution does not accept --samples/],
    [[file, '--recommend'], /agents record-execution does not accept --recommend/],
    [[file, '--input', file], /Unknown option '--input'/],
  ] as const) {
    fails(await agents(repo, ['record-execution', ...args]), message, args.join(' '));
  }
  assert.equal(existsSync(cacheRoot), false);
});

test('record-execution refuses a cache directory inside the worktree', async (t) => {
  const { env, repo, agents, input } = setup(t);
  const inside = join(repo, 'cache');
  const result = await agents(repo, ['record-execution', input(JSON.stringify(record))], { ...env, SVEGA_CACHE_DIR: inside });
  fails(result, /worktree/i, 'cache inside worktree');
  assert.equal(existsSync(inside), false);
});

test('record-execution shares history with linked worktrees and not with another repository', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega record wt é ')));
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
  const repo = join(root, 'one', 'repo');
  const sibling = join(root, 'two', 'repo');
  initCommittedGitRepo(repo, {});
  initCommittedGitRepo(sibling, {});
  const linked = join(root, 'linked é tree');
  if (tryExecGitSyncInProcess(repo, ['worktree', 'add', '--detach', linked], env) === undefined) {
    execFileSync('git', ['worktree', 'add', '--detach', linked], { cwd: repo, env, stdio: 'ignore' });
  }
  const agents = async (cwd: string, args: readonly string[]) => runCliInProcess(
    ['agents', ...args, '--cwd', cwd, '--home', home], { cwd, env });
  const save = async (cwd: string) => {
    const file = 'observation é.json';
    writeFileSync(join(cwd, file), JSON.stringify(record));
    const res = await agents(cwd, ['record-execution', file, '--json']);
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout) as unknown;
  };
  const storePath = (owner: string) => executionCostsPath(
    cacheRoot, basename(dirname(resolveRepoStateDir(join(owner, '.git'), env))));
  const executions = async (cwd: string) => {
    const res = await agents(cwd, ['executions', '--json']);
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout) as unknown;
  };

  assert.deepEqual(await save(linked), { status: 'recorded' });
  assert.deepEqual(await save(repo), { status: 'unchanged' });
  assert.deepEqual(JSON.parse(readFileSync(storePath(repo), 'utf8')), [record]);
  assert.deepEqual(await executions(linked), await executions(repo));
  assert.deepEqual(await executions(sibling), { phases: [] });
  assert.equal(existsSync(storePath(sibling)), false);
});
