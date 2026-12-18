import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import type test from 'node:test';
import { resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from './core/git.js';
import { withAmbientEnv } from './core/signing-env.js';
import { cachedRealGitPath, initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';

export interface RepoFixture {
  readonly root: string;
  readonly repo: string;
  readonly home: string;
  readonly cacheDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly git: (cwd: string, ...args: string[]) => string;
  readonly run: (args: readonly string[], opts?: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv }) => Promise<{
    readonly code: number;
    readonly stdout: string;
    readonly stderr: string;
  }>;
  readonly stateDir: () => string;
}

export function makeFixture(t: test.TestContext, files: Record<string, string> = { 'app.txt': 'v1\n' }): RepoFixture {
  const cacheRoot = resolveCacheRoot();
  mkdirSync(cacheRoot, { recursive: true });
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'svega-work-cli-')));
  t.after(() => rm(root, { recursive: true, force: true }));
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
    if (args.length === 2 && args[0] === 'rev-parse' && args[1] === 'HEAD') {
      const fast = tryResolveLooseHeadSync(cwd);
      if (fast !== undefined) return fast;
    }
    if (args.length === 3 && args[0] === 'commit' && (args[1] === '-am' || args[1] === '-qam') && args[2] !== undefined) {
      const fast = withAmbientEnv(baseEnv, () => tryCommitAllLooseSync(cwd, { message: args[2] ?? '', onlyTracked: true }));
      if (fast !== undefined) return fast;
    }
    return execFileSync('git', args, { cwd, env: baseEnv, encoding: 'utf8' }).trim();
  };

  const run = async (
    args: readonly string[],
    opts: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {},
  ) => runCliInProcess(
    ['--cwd', opts.cwd ?? repo, '--home', home, ...args],
    { cwd: opts.cwd ?? repo, env: opts.env ?? baseEnv, timeoutMs: 60_000 },
  );

  const commonDir = join(repo, '.git');
  const stateDir = () => resolveRepoStateDir(commonDir, baseEnv);

  return { root, repo, home, cacheDir, env: baseEnv, git, run, stateDir };
}

export function envWithoutGh(baseEnv: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  const safeBin = join(root, 'no-gh-bin');
  const git = join(safeBin, 'git');
  if (!existsSync(git)) {
    mkdirSync(safeBin, { recursive: true });
    symlinkSync(cachedRealGitPath(), git);
  }
  return { ...baseEnv, PATH: safeBin };
}
