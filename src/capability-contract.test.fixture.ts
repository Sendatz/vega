import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';

import { tmpdir } from 'node:os';

import { join } from 'node:path';

import { type TestContext } from 'node:test';

import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';

import { tryExecGitSyncInProcess } from './core/git.js';

export function quote(file: string): string {
  return process.platform === 'win32' ? `"${file}"` : `'${file}'`;
}

export function fixture(t: TestContext, parent = tmpdir()) {
  const root = realpathSync.native(mkdtempSync(join(parent, 'svega-capabilities-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const cache = join(root, 'cache');
  mkdirSync(home);
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, SVEGA_CACHE_DIR: cache,
    GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
  };
  initCommittedGitRepo(repo, {}, 'Initial commit');
  const git = (...args: string[]) => (tryExecGitSyncInProcess(repo, args, env) ?? execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' })).trim();

  async function run(args: readonly string[], code = 0, options: {
    readonly input?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly stderr?: RegExp;
    readonly formalTypedExecutor?: NonNullable<Parameters<typeof runCliInProcess>[1]>['formalTypedExecutor'];
  } = {}) {
    const result = await runCliInProcess(['--cwd', repo, ...args], {
      cwd: root,
      env: { ...env, ...options.env },
      ...(options.input === undefined ? {} : { input: options.input }),
      ...(options.formalTypedExecutor === undefined ? {} : { formalTypedExecutor: options.formalTypedExecutor }),
      timeoutMs: 30_000,
    });
    assert.equal(result.code, code, `${args.join(' ')}\n${result.stderr}${result.stdout}`);
    if (options.stderr === undefined) assert.equal(result.stderr, '');
    else assert.match(result.stderr, options.stderr);
    return result.stdout;
  }

  return { root, repo, cache, git, run };
}

export function writePack(root: string, capabilities: object) {
  const pack = join(root, 'pack');
  mkdirSync(pack, { recursive: true });
  writeFileSync(join(pack, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'fixture-pack', name: 'Fixture policy', scope: 'team', ...capabilities,
  }));
  return pack;
}
