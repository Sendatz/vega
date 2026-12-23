import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';

import { tmpdir } from 'node:os';

import { join } from 'node:path';

import type { TestContext } from 'node:test';

import { resolveCachePaths } from '../core/cache.js';

import { tryExecGitSyncInProcess } from '../core/git.js';

import type { StackId, StaticCheckOptions } from '../types.js';

export async function fixture(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'svega-runner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktreeRoot = join(root, 'target');
  const cachePaths = resolveCachePaths('generic', 'test', { SVEGA_CACHE_DIR: join(root, 'cache') });
  await mkdir(worktreeRoot);
  return { root, worktreeRoot, cachePaths };
}

export async function staticOptions(t: TestContext, stack: StackId): Promise<StaticCheckOptions> {
  const { worktreeRoot, cachePaths } = await fixture(t);
  return {
    profile: {
      stack, worktreeRoot, worktreeId: 'test', baseRef: 'HEAD', baseSha: 'sha',
      scope: { baseRef: 'HEAD', baseSha: 'sha', changedFiles: [], changedLines: new Map() },
      projectName: 'fixture', workspaceRoots: [], policyPreset: 'standard',
    },
    cachePaths,
    svegaRoot: worktreeRoot,
  };
}

export async function missingCli(): Promise<never> {
  throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
}

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
};

export function inProcessGit(cwd: string, args: readonly string[]): string {
  const full = ['-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args];
  const out = tryExecGitSyncInProcess(cwd, full, isolatedGitEnv);
  if (out === undefined) throw new Error(`Unexpected external git in pure specialized-runners test: ${args.join(' ')}`);
  return out;
}
