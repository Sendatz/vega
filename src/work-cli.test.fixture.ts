import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import type test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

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
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const cacheDir = join(root, 'cache');
  mkdirSync(repo, { recursive: true });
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

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env: baseEnv, encoding: 'utf8' }).trim();

  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test User');
  git(repo, 'config', 'user.email', 'test@example.com');
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repo, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');

  const run = async (
    args: readonly string[],
    opts: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {},
  ) => {
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [cli, '--cwd', opts.cwd ?? repo, '--home', home, ...args],
        { cwd: opts.cwd ?? repo, env: opts.env ?? baseEnv, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
      );
      return { code: 0, stdout, stderr };
    } catch (error) {
      const err = error as { code?: number; stdout?: string; stderr?: string };
      return {
        code: typeof err.code === 'number' ? err.code : 1,
        stdout: err.stdout ?? '',
        stderr: err.stderr ?? '',
      };
    }
  };

  const stateDir = () => {
    const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
    return resolveRepoStateDir(commonDir, baseEnv);
  };

  return { root, repo, home, cacheDir, env: baseEnv, git, run, stateDir };
}

export function envWithoutGh(baseEnv: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  const safeBin = join(root, 'no-gh-bin');
  const git = join(safeBin, 'git');
  if (!existsSync(git)) {
    mkdirSync(safeBin, { recursive: true });
    const gitPath = execFileSync('which', ['git'], { env: { ...baseEnv, PATH: process.env.PATH }, encoding: 'utf8' }).trim();
    symlinkSync(gitPath, git);
  }
  return { ...baseEnv, PATH: safeBin };
}
