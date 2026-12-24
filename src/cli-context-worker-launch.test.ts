import assert from 'node:assert/strict';
import fs, { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runCli } from './cli-main.js';
import { fixture, isolatedCliEnv } from './cli-pure.test.fixture.js';
import { withAmbientEnv } from './core/signing-env.js';

function hideHostOrca(t: TestContext, shim: string): void {
  const { accessSync, statSync } = fs;
  t.mock.method(fs, 'accessSync', (path: string, mode?: number) => {
    if (basename(path) === 'orca' && path !== shim) throw new Error('hidden');
    accessSync(path, mode);
  });
  t.mock.method(fs, 'statSync', (path: string, options?: fs.StatSyncOptions) =>
    basename(path) === 'Orca.app' ? undefined : statSync(path, options));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

function setup(t: TestContext) {
  const { cwd, home, root } = fixture(t);
  const shim = join(root, 'bin', 'orca');
  hideHostOrca(t, shim);
  const run = async (argv: readonly string[], extra: NodeJS.ProcessEnv = {}) => {
    const env = { ...isolatedCliEnv, PATH: `${join(root, 'bin')}${delimiter}${isolatedCliEnv.PATH}`, ...extra };
    let stdout = '';
    let stderr = '';
    const code = await withAmbientEnv(env, () => runCli([...argv, '--cwd', cwd, '--home', home], {
      env, stdout: (data) => { stdout += data; }, stderr: (data) => { stderr += data; },
    }));
    return { code, stdout, stderr };
  };
  const context = async (flags: readonly string[], extra?: NodeJS.ProcessEnv) => {
    const result = await run(['context', '--json', ...flags], extra);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const installOrca = () => {
    mkdirSync(join(root, 'bin'));
    writeFileSync(shim, '');
    chmodSync(shim, 0o755);
  };
  return { run, context, installOrca };
}

const activeOrca = { ORCA_TERMINAL_HANDLE: 'synthetic' };

test('context --worker-launch direct bypasses an active Orca session', async (t) => {
  const { context } = setup(t);
  for (const flags of [['--worker-launch', 'direct', '--pstack'], ['--worker-launch=direct', '--no-pstack']]) {
    const { execution, pstack } = await context(flags, activeOrca);
    const { spawn, ...route } = execution;
    assert.deepEqual(route, {
      recommendedMode: 'direct', orchestrator: 'git-worktree', activeSession: false,
      worktreeOwnership: 'vega', shellCliDispatch: 'explicit-direct',
    });
    assert.match(spawn, /bounded results/);
    assert.equal(pstack.enabled, flags.includes('--pstack'));
  }
});

test('context --worker-launch orca requires Orca and auto keeps the default route', async (t) => {
  const { run, context, installOrca } = setup(t);
  const absent = await run(['context', '--json', '--worker-launch', 'orca']);
  assert.equal(absent.code, 1);
  assert.equal(absent.stdout, '');
  assert.match(absent.stderr, /workerLaunch 'orca' requires/);
  assert.equal((await context(['--worker-launch=orca'], activeOrca)).execution.orchestrator, 'orca');
  installOrca();
  assert.equal((await context(['--worker-launch', 'orca'])).execution.orchestrator, 'orca');
  for (const env of [{}, activeOrca]) {
    assert.deepEqual((await context(['--worker-launch', 'auto'], env)).execution, (await context([], env)).execution);
  }
});

test('context rejects invalid or repeated --worker-launch values before returning a route', async (t) => {
  const { run } = setup(t);
  const cases: readonly (readonly [readonly string[], RegExp])[] = [
    [['--worker-launch', 't3'], /must be one of auto, direct, orca/],
    [['--worker-launch='], /must be one of/],
    [['--worker-launch', ''], /must be one of/],
    [['--worker-launch'], /worker-launch/],
    [['--worker-launch', '--pstack'], /worker-launch/],
    [['--worker-launch', 'direct', '--worker-launch', 'direct'], /only once/],
    [['--worker-launch=direct', '--worker-launch=orca'], /only once/],
    [['--worker-launch', 'auto', '--worker-launch=direct'], /only once/],
  ];
  for (const [flags, expected] of cases) {
    const result = await run(['context', '--json', ...flags]);
    assert.equal(result.code, 1, flags.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, expected);
  }
});

test('--worker-launch is listed in context help and unknown to other commands', async (t) => {
  const { run } = setup(t);
  assert.match((await run(['context', '--help'])).stdout, /\[--worker-launch <auto\|direct\|orca>\]/);
  const other = await run(['status', '--worker-launch', 'direct']);
  assert.equal(other.code, 1);
  assert.match(other.stderr, /Unknown option '--worker-launch'/);
});
