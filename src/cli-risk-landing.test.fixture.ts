import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { ensureSharedRiskLandingGhShim } from './cli-landing-install.test.fixture.js';
import { activateRiskFakeGh, landingEnvironment } from './cli-landing.test.fixture.js';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { ensureDir, resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from './core/git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './core/git-operations.test.fixture.js';
import { defaultWorkStorePath } from './core/work.js';

export const source = 'export const empty = null;\n';
export const changedSource = 'export const empty = [];\n';
export const testSource = "import test from 'node:test';\ntest('search', () => {});\n";

export const fixtureEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
  TMPDIR: process.env.TMPDIR,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

export async function fixtureDir(t: TestContext, prefix: string): Promise<string> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = realpathSync(mkdtempSync(join(cacheRoot, prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

export function git(cwd: string, ...args: string[]): string {
  const fast = tryExecGitSyncInProcess(cwd, args, fixtureEnv);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', args, { cwd, env: fixtureEnv, encoding: 'utf8' }).trim();
}

export function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function fixtureAssertion(baseFiles: Readonly<Record<string, string>>): string {
  if ('search.js' in baseFiles) return `
    const { empty } = await import('./search.js');
    assert.ok(empty === null || (Array.isArray(empty) && empty.length === 0));`;
  if ('large.js' in baseFiles) return `
    const files = ['./large.js', './moved.js'].filter(existsSync);
    const values = await Promise.all(files.map(async file => {
      const { value0, value150 } = await import(file);
      return [value0, value150];
    }));
    assert.deepEqual(values, [[0, 150]]);`;
  if ('.svega.json' in baseFiles) {
    const patterns = `const paths = JSON.parse(readFileSync('.svega.json', 'utf8')).guard.protectedPaths.map(rule => rule.pattern);`;
    if ('package-lock.json' in baseFiles) return String.raw`
      ${patterns}
      const locks = ['package-lock.json', 'old-lock.txt'].filter(existsSync).map(file => readFileSync(file, 'utf8'));
      assert.deepEqual([paths, locks], [['secrets/**'], ['{\n  "a": 1\n}\n']]);`;
    return `
      ${patterns}
      assert.deepEqual(paths, ['.env', 'secrets/']);`;
  }
  if ('src/secret.ts' in baseFiles) return String.raw`
    const text = readFileSync('src/secret.ts', 'utf8');
    assert.ok(text === 'export const empty = null;\n' || text === 'export const empty = [];\n');`;
  throw new Error('Missing assertion for landing fixture');
}

export async function reviewedTask(
  t: TestContext,
  baseFiles: Readonly<Record<string, string>>,
  change: (worktree: string, succeed: (...args: string[]) => Promise<void>) => void | Promise<void>,
) {
  const root = await fixtureDir(t, 'svega-risk-landing-');
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const ghLog = join(root, 'gh.log');
  for (const dir of [home, bin]) mkdirSync(dir);
  initCommittedGitRepo(repo, baseFiles, 'init');

  const env: NodeJS.ProcessEnv = {
    ...fixtureEnv, ...landingEnvironment(),
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    PATH: `${bin}${delimiter}${fixtureEnv.PATH}`,
  };
  symlinkSync(ensureSharedRiskLandingGhShim(), join(bin, 'gh'));

  const run = (...args: string[]) =>
    runCliInProcess(['--cwd', repo, '--home', home, ...args], { cwd: repo, env, timeoutMs: 60_000 });
  const succeed = async (...args: string[]) => {
    const result = await run(...args);
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  };

  await succeed('task', 'add', 'Change search', '--change', '--owner', 'implementer');
  await succeed('task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '-e', `
    const assert = require('node:assert/strict');
    const { existsSync, readFileSync } = require('node:fs');
    require('node:test')('landing fixture', async () => {
      ${fixtureAssertion(baseFiles)}
    });
  `);
  const commonDir = join(repo, '.git');
  const store = JSON.parse(readFileSync(defaultWorkStorePath(resolveRepoStateDir(commonDir, env)), 'utf8'));
  const worktree = store.items[0].binding.worktreeRoot as string;
  await change(worktree, succeed);
  if (tryCommitAllLooseSync(worktree, { message: 'change search' }) === undefined) {
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-m', 'change search');
  }
  await succeed('task', 'run-checks', 'task-1');
  await succeed('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'verified');
  activateRiskFakeGh(
    bin,
    ghLog,
    tryResolveLooseHeadSync(worktree) ?? git(worktree, 'rev-parse', 'HEAD'),
    tryResolveLooseHeadSync(repo) ?? git(repo, 'rev-parse', 'main'),
  );
  writeFileSync(join(bin, 'gh-queue-absence'), '');

  const ghCalls = () => existsSync(ghLog) ? readFileSync(ghLog, 'utf8').trim().split('\n') : [];
  env.SVEGA_PR_HEAD_SHA = tryResolveLooseHeadSync(worktree) ?? git(worktree, 'rev-parse', 'HEAD');
  const invoke = (...args: string[]) => runCliInProcess(['--cwd', worktree, '--home', home, ...args], { cwd: worktree, env });
  const verify = async () => {
    await succeed('task', 'check-merge', 'task-1');
    const trust = await invoke('trust', 'approve');
    assert.equal(trust.code, 0, trust.stderr);
    const issued = await invoke('pr', 'verify-features', '--pr', '42', '--by', 'reviewer', '--json');
    assert.equal(issued.code, 0, issued.stdout + issued.stderr);
  };
  return { run, ghCalls, verify, invoke };
}
