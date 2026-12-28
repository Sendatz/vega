import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { delimiter, join, dirname } from 'node:path';
import type test from 'node:test';
import { resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './core/git-operations.test.fixture.js';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { cachedRealGitPath } from './host-tools.test.fixture.js';
import type { WorkExecutor } from './runners/work.js';

export interface RepoFixture {
  readonly root: string;
  readonly repo: string;
  readonly home: string;
  readonly cacheDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly git: (cwd: string, ...args: string[]) => string;
  readonly run: (args: readonly string[], opts?: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly workExecutor?: WorkExecutor;
  }) => Promise<{
    readonly code: number;
    readonly stdout: string;
    readonly stderr: string;
  }>;
  readonly stateDir: () => string;
}

export function makeFixture(
  t: test.TestContext,
  files: Record<string, string> = { 'app.txt': 'v1\n' },
  fixtureGit: typeof tryExecGitSyncInProcess = tryExecGitSyncInProcess,
): RepoFixture {
  const cacheRoot = resolveCacheRoot();
  mkdirSync(cacheRoot, { recursive: true });
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'svega-work-cli-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const cacheDir = join(root, 'cache');
  mkdirSync(home, { recursive: true });

  const offlineEnv = envWithoutGh({
    HOME: home,
    TMPDIR: root,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: cacheDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_ATTR_NOSYSTEM: '1',
  }, root);
  const nodeBin = join(root, 'node-bin');
  mkdirSync(nodeBin);
  symlinkSync(process.execPath, join(nodeBin, 'node'));
  const baseEnv = { ...offlineEnv, PATH: `${nodeBin}${delimiter}${offlineEnv.PATH}` };

  initCommittedGitRepo(repo, files, 'init');

  const git = (cwd: string, ...args: string[]) => {
    const fast = fixtureGit(cwd, args, baseEnv);
    if (fast !== undefined) return fast.trim();
    return execFileSync('git', args, { cwd, env: baseEnv, encoding: 'utf8' }).trim();
  };

  const run = async (
    args: readonly string[],
    opts: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv; readonly workExecutor?: WorkExecutor } = {},
  ) => runCliInProcess(
    ['--cwd', opts.cwd ?? repo, '--home', home, ...args],
    {
      cwd: opts.cwd ?? repo,
      env: opts.env ?? baseEnv,
      timeoutMs: 60_000,
      ...(opts.workExecutor === undefined ? {} : { workExecutor: opts.workExecutor }),
    },
  );

  const commonDir = join(repo, '.git');
  const stateDir = () => resolveRepoStateDir(commonDir, baseEnv);

  return { root, repo, home, cacheDir, env: baseEnv, git, run, stateDir };
}

export function envWithoutGh(baseEnv: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  if (process.platform === 'win32') {
    return { ...baseEnv, PATH: [dirname(cachedRealGitPath()), dirname(process.execPath)].join(delimiter), ComSpec: process.env.ComSpec };
  }
  const safeBin = join(root, 'no-gh-bin');
  const git = join(safeBin, 'git');
  if (!existsSync(git)) {
    mkdirSync(safeBin, { recursive: true });
    symlinkSync(cachedRealGitPath(), git);
  }
  return { ...baseEnv, PATH: safeBin };
}
