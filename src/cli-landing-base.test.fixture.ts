import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type test from 'node:test';
import { cachedRealGitPath, initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { copyTemplateDirSync, ensureDir, resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess } from './core/git.js';

export interface Run { readonly code: number; readonly stdout: string; readonly stderr: string }

function write(root: string, path: string, content: string): void {
  writeFileSync(join(root, path), content);
}

export const lib = (n: number, extra = '') => `export function value() {\n  return ${n};\n}\n${extra}`;
export const caller = (extra = '') => `import { value } from './lib.mjs';\n\nexport const doubled = () => value() * 2;\n${extra}`;
export const notes = (marks: Readonly<Record<number, string>> = {}) =>
  `${Array.from({ length: 10 }, (_, i) => `line ${i + 1}${marks[i + 1] ?? ''}`).join('\n')}\n`;
const libTest = "import test from 'node:test';\nimport { value } from './lib.mjs';\ntest('value', () => { if (value() !== 2) throw new Error('value'); });\n";

let sharedLandingBaseGhShim: string | undefined;

function installFakeGh(root: string): void {
  if (sharedLandingBaseGhShim === undefined) {
    const dir = mkdtempSync(join(tmpdir(), 'svega-landing-base-gh-'));
    process.once('exit', () => {
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    });
    const shim = join(dir, 'gh');
    writeFileSync(shim, `#!/bin/sh
set -eu
bin_dir="\${0%/*}"
root_dir="\${bin_dir%/*}"
read -r branch < "$root_dir/branch" || [ -n "$branch" ]
exec "\${NODE:-node}" "$root_dir/gh-api.cjs" "$@"
`, { mode: 0o755 });
    sharedLandingBaseGhShim = shim;
  }
  const ghTarget = join(root, 'bin', 'gh');
  rmSync(ghTarget, { force: true });
  symlinkSync(sharedLandingBaseGhShim, ghTarget);
}

export async function reviewedTask(t: test.TestContext, overlap = false, pinBase = false) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'svega-landing-base-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const origin = join(root, 'origin.git');
  for (const dir of [repo, home, bin]) mkdirSync(dir);
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync(cachedRealGitPath(), join(bin, 'git'));
  const env: NodeJS.ProcessEnv = {
    PATH: bin,
    TMPDIR: root,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const git = (cwd: string, ...args: string[]): string => {
    const fast = tryExecGitSyncInProcess(cwd, args, env);
    if (fast !== undefined) return fast.trim();
    return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  };
  installFakeGh(root);
  initCommittedGitRepo(repo, {
    'lib.mjs': lib(1),
    'caller.mjs': caller(),
    'notes.txt': notes(),
  }, 'init');
  const b0 = readFileSync(join(repo, '.git', 'refs', 'heads', 'main'), 'utf8').trim();
  mkdirSync(join(origin, 'refs', 'heads'), { recursive: true });
  copyTemplateDirSync(join(repo, '.git', 'objects'), join(origin, 'objects'));
  writeFileSync(join(origin, 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(origin, 'config'), '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n');
  writeFileSync(join(origin, 'refs', 'heads', 'main'), `${b0}\n`);
  mkdirSync(join(repo, '.git', 'refs', 'remotes', 'origin'), { recursive: true });
  writeFileSync(join(repo, '.git', 'refs', 'remotes', 'origin', 'main'), `${b0}\n`);
  writeFileSync(join(repo, '.git', 'refs', 'remotes', 'origin', 'HEAD'), 'ref: refs/remotes/origin/main\n');
  writeFileSync(
    join(repo, '.git', 'config'),
    `${readFileSync(join(repo, '.git', 'config'), 'utf8')}[remote "origin"]\n\turl = ${origin}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n`,
  );
  const run = (...args: string[]): Promise<Run> =>
    runCliInProcess(['--cwd', repo, '--home', home, ...args], { cwd: repo, env, timeoutMs: 90_000 });
  const succeed = async (...args: string[]): Promise<Run> => {
    const result = await run(...args);
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result;
  };
  const added = await succeed('task', 'add', 'Change value', '--change', '--owner', 'implementer', ...(pinBase ? ['--base', b0] : []));
  const worktree = /^Worktree {2}(.+)$/m.exec(added.stdout)?.[1];
  assert.ok(worktree, added.stdout);
  const branch = git(worktree, 'symbolic-ref', '--short', 'HEAD');
  writeFileSync(join(root, 'branch'), branch);
  const valueTapProbe = `PATH=/usr/bin:/bin
if grep -Eq '^  return [12];$' lib.mjs; then
  printf "TAP version 13\\n# Subtest: value\\nok 1 - value\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 0
else
  printf "TAP version 13\\n# Subtest: value\\nnot ok 1 - value\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  failureType: 'testCodeFailure'\\n  error: 'unexpected value'\\n  code: 'ERR_ASSERTION'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 0\\n# fail 1\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 1
fi`;
  if (process.platform !== 'win32') {
    await succeed('task', 'reproduce', 'task-1', '--accept-passing-base', '--', '/bin/sh', '-c', valueTapProbe);
  } else {
    await succeed('task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '--test-reporter=tap', '--input-type=module', '-e',
      "import test from 'node:test'; import assert from 'node:assert/strict'; import * as lib from './lib.mjs'; test('value', () => { assert.equal(typeof lib.value, 'function'); assert.ok([1, 2].includes(lib.value())); });");
  }
  write(worktree, 'lib.mjs', lib(2));
  write(worktree, 'lib.test.mjs', libTest);
  if (overlap) write(worktree, 'notes.txt', notes({ 2: ' (task)' }));
  if (tryCommitAllLooseSync(worktree, { message: 'change value' }) === undefined) {
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-m', 'change value');
  }
  git(worktree, 'push', 'origin', branch);
  await succeed('task', 'run-checks', 'task-1');
  await succeed('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'verified value() returns 2');

  const trunkCommit = (files: Readonly<Record<string, string>>): string => {
    for (const [path, content] of Object.entries(files)) write(repo, path, content);
    const fast = tryCommitAllLooseSync(repo, { message: 'trunk change' });
    if (fast === undefined) {
      git(repo, 'add', '-A');
      git(repo, 'commit', '-m', 'trunk change');
    }
    git(repo, 'push', 'origin', 'main');
    return fast ?? git(repo, 'rev-parse', 'origin/main');
  };
  const commit = (files: Readonly<Record<string, string>>, message: string): string => {
    for (const [path, content] of Object.entries(files)) write(worktree, path, content);
    const fast = tryCommitAllLooseSync(worktree, { message });
    if (fast === undefined) {
      git(worktree, 'add', '-A');
      git(worktree, 'commit', '-m', message);
    }
    git(worktree, 'push', '-f', 'origin', branch);
    return fast ?? git(worktree, 'rev-parse', 'HEAD');
  };
  const update = (mode: 'merge' | 'rebase'): void => {
    if (mode === 'merge') git(worktree, 'merge', '--no-edit', 'origin/main');
    else git(worktree, 'rebase', 'origin/main');
    git(worktree, 'push', '-f', 'origin', branch);
  };
  const checkMerge = () => run('task', 'check-merge', 'task-1', '--trunk', 'origin/main');
  const rereview = async (): Promise<Run> => {
    const checks = await succeed('task', 'run-checks', 'task-1');
    await succeed('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer2', '--evidence', 'verified updated head');
    return checks;
  };
  const stateDir = resolveRepoStateDir(join(repo, '.git'), env);
  const verdicts = () => JSON.parse(readFileSync(join(stateDir, 'verdicts.json'), 'utf8')) as Array<Record<string, unknown>>;
  return { b0, verdicts, worktree, run, succeed, trunkCommit, commit, update, checkMerge, rereview, git: (...args: string[]) => git(worktree, ...args) };
}

export type Task = Awaited<ReturnType<typeof reviewedTask>>;

export async function updatedAndReviewed(task: Task, mode: 'merge' | 'rebase') {
  const t1 = task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  const before = await task.checkMerge();
  assert.equal(before.code, 1, `${before.stdout}${before.stderr}`);
  assert.match(before.stdout, /^Trunk impact: check-merge-result$/m);
  task.update(mode);
  const head = task.commit({ 'lib.mjs': lib(2, 'export const VALUE_SCALE = 1;\n') }, 'adapt after testing the combined tree');
  const status = await task.succeed('task', 'status');
  assert.match(status.stdout, /In progress \(Patch changed/);
  const checks = await task.rereview();
  return { t1, head, checks };
}

export async function fastUpdatedAndReviewed(task: Task, mode: 'merge' | 'rebase') {
  const t1 = task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  task.update(mode);
  const head = task.commit({ 'lib.mjs': lib(2, 'export const VALUE_SCALE = 1;\n') }, 'adapt after testing the combined tree');
  const checks = await task.rereview();
  return { t1, head, checks };
}
