import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';

import { tmpdir } from 'node:os';

import { dirname, join } from 'node:path';

import type test from 'node:test';

import { hermeticGitEnv, initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { linkHostTools } from './host-tools.test.fixture.js';

import { tryExecGitSyncInProcess } from './core/git.js';

export const samples = [true, true, true, false].map((passed, index) => ({
  runId: `run-${index}`, targetId: 'cheap', passed, timestamp: `2026-01-0${index + 1}T00:00:00Z`, costUsd: 0.5,
}));

export function setup(t: test.TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'svega-economics-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const configDir = join(home, '.config', 'svega');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'agents.json'), JSON.stringify({
    version: 1,
    targets: [{ id: 'cheap', harness: 'claude', costTier: 'low' }],
    strategy: { kind: 'fixed', target: 'cheap' },
  }));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...hermeticGitEnv,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const economics = async (...args: string[]) => runCliInProcess(
    ['agents', 'economics', '--cwd', root, '--home', home, ...args],
    { cwd: root, env, timeoutMs: 60_000 },
  );
  const write = (content: string) => writeFileSync(join(root, 'samples.json'), content);
  return { economics, write };
}

export function giveTargetsModels(repo: string, escalation?: { afterFailures: number; target: string }) {
  writeFileSync(join(dirname(repo), 'home', '.config', 'svega', 'agents.json'), JSON.stringify({
    version: 1,
    targets: [
      { id: 'cheap', harness: 'claude', costTier: 'low', model: 'vendor-small' },
      { id: 'strong', harness: 'claude', costTier: 'high', model: 'vendor-large' },
    ],
    strategy: { kind: 'fixed', target: 'strong' },
    ...(escalation === undefined ? {} : { escalation }),
  }));
}

export function git(cwd: string, ...args: string[]): string {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  return (tryExecGitSyncInProcess(cwd, args, env) ?? execFileSync('git', args, { cwd, env, encoding: 'utf8' })).trim();
}

let sharedExitOneShim: string | undefined;

function getSharedExitOneShim(): string {
  if (sharedExitOneShim !== undefined) return sharedExitOneShim;
  const dir = mkdtempSync(join(tmpdir(), 'svega-econ-shims-'));
  process.once('exit', () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const shim = join(dir, 'exit-1.sh');
  writeFileSync(shim, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  sharedExitOneShim = shim;
  return shim;
}

export function linkExitOneShim(targetPath: string): void {
  rmSync(targetPath, { force: true });
  if (process.platform !== 'win32') {
    symlinkSync(getSharedExitOneShim(), targetPath);
  } else {
    writeFileSync(targetPath, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  }
}

export function setupPureRepo(
  t: test.TestContext,
  options: {
    readonly commandExecutor?: NonNullable<Parameters<typeof runCliInProcess>[1]>['commandExecutor'];
  } = {},
) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'svega-economics-repo-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const configDir = join(home, '.config', 'svega');
  for (const dir of [repo, bin, configDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(configDir, 'agents.json'), JSON.stringify({
    version: 1,
    targets: [
      { id: 'cheap', harness: 'claude', costTier: 'low' },
      { id: 'strong', harness: 'codex', costTier: 'high' },
    ],
    strategy: { kind: 'fixed', target: 'strong' },
  }));
  initCommittedGitRepo(repo, { 'search.js': 'export const limit = 1;\n' }, 'init');
  const tools = linkHostTools(bin);
  linkExitOneShim(join(bin, 'gh'));
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    TMPDIR: root,
    ...tools,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const run = async (...args: string[]) => runCliInProcess(
    ['--cwd', repo, '--home', home, ...args],
    {
      cwd: repo,
      env,
      timeoutMs: 60_000,
      ...(options.commandExecutor === undefined ? {} : { commandExecutor: options.commandExecutor }),
    },
  );
  const succeed = async (...args: string[]) => {
    const result = await run(...args);
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  const stored = () => {
    const directory = join(root, 'cache', 'economics');
    if (!existsSync(directory)) return [];
    return readdirSync(directory).flatMap((file) => readFileSync(join(directory, file), 'utf8').trim().split('\n'))
      .map((line) => JSON.parse(line));
  };
  return { repo, home, bin, env, run, succeed, stored };
}

export const searchLimitTapProbe = `PATH=/usr/bin:/bin
if grep -Eq '^export const limit = [1-9][0-9]*;$' search.js; then
  printf "TAP version 13\\n# Subtest: search limit is a positive integer\\nok 1 - search limit is a positive integer\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 0
else
  printf "TAP version 13\\n# Subtest: search limit is a positive integer\\nnot ok 1 - search limit is a positive integer\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  failureType: 'testCodeFailure'\\n  error: 'invalid limit'\\n  code: 'ERR_ASSERTION'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 0\\n# fail 1\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 1
fi`;

export async function registerSearchLimitProbe(succeed: (...args: string[]) => Promise<string>, id: string) {
  if (process.platform !== 'win32') {
    await succeed('task', 'reproduce', id, '--accept-passing-base', '--', '/bin/sh', '-c', searchLimitTapProbe);
    return;
  }
  await succeed('task', 'reproduce', id, '--accept-passing-base', '--', process.execPath, '-e', `
    require('node:test')('search limit is a positive integer', async () => {
      const { limit } = await import('./search.js');
      require('node:assert/strict').ok(Number.isInteger(limit) && limit > 0);
    });
  `);
}
