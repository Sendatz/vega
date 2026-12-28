import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';

import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';

import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';

import { tmpdir } from 'node:os';

import { join } from 'node:path';

import type { TestContext } from 'node:test';

import { tryCommitAllLooseSync } from './core/git.js';
import { tryExecFixtureGitSync } from './core/git-operations.test.fixture.js';


export function fixture(
  t: TestContext,
  options: {
    readonly commandExecutor?: NonNullable<Parameters<typeof runCliInProcess>[1]>['commandExecutor'];
    readonly execGit?: typeof tryExecFixtureGitSync;
  } = {},
) {
  const execGit = options.execGit ?? tryExecFixtureGitSync;
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'svega-pyramid-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const cache = join(root, 'cache');
  const gitConfig = join(root, 'gitconfig');
  writeFileSync(gitConfig, '');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(root, 'home'), SVEGA_CACHE_DIR: cache,
    XDG_CONFIG_HOME: join(root, 'config'), GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' };
  mkdirSync(cwd);
  initCommittedGitRepo(cwd, {}, 'Initial commit');
  const main = checkout(cwd);

  function checkout(cwd: string, processEnv = env) {
    const git = (...args: string[]) => {
      const fast = execGit(cwd, args, processEnv);
      if (fast !== undefined) return fast.trim();
      return execFileSync('git', args, { cwd, env: processEnv, encoding: 'utf8', stdio: 'pipe' }).trim();
    };

    async function cli(...args: string[]) {
      return runCliInProcess(['--cwd', cwd, ...args], {
        cwd,
        env: processEnv,
        ...(options.commandExecutor === undefined ? {} : { commandExecutor: options.commandExecutor }),
      });
    }

    async function json(args: readonly string[], code = 0): Promise<unknown> {
      const result = await cli(...args, '--json');
      assert.equal(result.status, code, result.stderr || result.stdout);
      return JSON.parse(result.stdout);
    }

    function commit(file: string, contents: string, message: string) {
      writeFileSync(join(cwd, file), contents);
      const fast = tryCommitAllLooseSync(cwd, { message });
      if (fast !== undefined) return fast;
      git('add', '--', file);
      git('commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    }

    return { cwd, git, cli, json, commit };
  }

  return { root, cache, env, checkout, ...main };
}

export function recordArgs(pr: string) {
  return ['verdict', 'record', '--pr', pr, '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', 'pass', '--summary', 'Independent review', '--evidence', 'test run'];
}
