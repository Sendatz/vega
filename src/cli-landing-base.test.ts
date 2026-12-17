import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ensureDir, resolveCacheRoot } from './core/cache.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
const gitEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
  TMPDIR: process.env.TMPDIR,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test User',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test User',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();
}

function write(root: string, path: string, content: string): void {
  writeFileSync(join(root, path), content);
}

const lib = (n: number, extra = '') => `export function value() {\n  return ${n};\n}\n${extra}`;
const caller = (extra = '') => `import { value } from './lib.mjs';\n\nexport const doubled = () => value() * 2;\n${extra}`;
const notes = (marks: Readonly<Record<number, string>> = {}) =>
  `${Array.from({ length: 10 }, (_, i) => `line ${i + 1}${marks[i + 1] ?? ''}`).join('\n')}\n`;
const libTest = "import test from 'node:test';\nimport { value } from './lib.mjs';\ntest('value', () => { if (value() !== 2) throw new Error('value'); });\n";

function fakeGh(root: string): string {
  return `#!${process.execPath}
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
const branch = fs.readFileSync(${JSON.stringify(join(root, 'branch'))}, 'utf8').trim();
const head = git('rev-parse', 'refs/heads/' + branch);
const trunk = git('rev-parse', 'refs/remotes/origin/main');
const requiredCiFixture = (${requiredCiFixture.toString()});
const requiredCiResponse = requiredCiFixture(args, { repo: 'lab/repo', branch: 'main', head, trunk });
if (requiredCiResponse !== undefined) {
  process.stdout.write(JSON.stringify(requiredCiResponse));
  process.exit(0);
}
const respond = value => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
if (args.length === 4 && args[0] === 'repo' && args[1] === 'view' && args[2] === '--json' && args[3] === 'defaultBranchRef,nameWithOwner,url') {
  respond({ defaultBranchRef: { name: 'main', target: { oid: trunk } }, nameWithOwner: 'lab/repo', url: 'https://github.com/lab/repo' });
}
if (args.length === 5 && args[0] === 'pr' && args[1] === 'view' && args[2] === branch && args[3] === '--json' && args[4] === 'number,state,headRefOid') {
  respond({ number: 42, state: 'OPEN', headRefOid: head });
}
if (args.length === 5 && args[0] === 'pr' && args[1] === 'view' && args[2] === branch && args[3] === '--json' && args[4] === 'number,headRefName,baseRefName,headRefOid') {
  respond({ number: 42, headRefName: branch, baseRefName: 'main', headRefOid: head });
}
if (args.length === 5 && args[0] === 'pr' && args[1] === 'view' && args[2] === branch && args[3] === '--json' && args[4] === 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup') {
  respond({ number: 42, state: 'OPEN', headRefOid: head, mergedAt: null, mergeCommit: null,
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }] });
}
if (args.length === 5 && args[0] === 'pr' && args[1] === 'view' && args[2] === '42' && args[3] === '--json' &&
    (args[4] === 'state,mergedAt,baseRefName,headRefOid,baseRefOid' || args[4] === 'state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup')) {
  respond({ number: 42, state: 'OPEN', baseRefName: 'main', baseRefOid: trunk, headRefOid: head,
    mergedAt: null, mergeCommit: null, statusCheckRollup: [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }] });
}
if (args.length === 5 && args[0] === 'pr' && args[1] === 'view' && args[2] === '42' && args[3] === '--json' &&
    args[4] === 'state,mergedAt,baseRefName,headRefOid,mergeCommit') {
  respond({ number: 42, state: 'OPEN', baseRefName: 'main', headRefOid: head, mergedAt: null, mergeCommit: null });
}
process.exit(1);
`;
}

interface Run { readonly code: number; readonly stdout: string; readonly stderr: string }

async function reviewedTask(t: test.TestContext, overlap = false) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'svega-landing-base-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const origin = join(root, 'origin.git');
  for (const dir of [repo, home, bin]) mkdirSync(dir);
  const env: NodeJS.ProcessEnv = {
    ...gitEnv,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    PATH: `${bin}${delimiter}${gitEnv.PATH}`,
  };
  writeFileSync(join(bin, 'gh'), fakeGh(root), { mode: 0o755 });

  git(repo, 'init', '-b', 'main');
  write(repo, 'lib.mjs', lib(1));
  write(repo, 'caller.mjs', caller());
  write(repo, 'notes.txt', notes());
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'init');
  git(root, 'init', '-b', 'main', '--bare', origin);
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  const b0 = git(repo, 'rev-parse', 'HEAD');

  const run = async (...args: string[]): Promise<Run> => {
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath, [cli, '--cwd', repo, '--home', home, ...args], { cwd: repo, env, timeout: 90_000 },
      );
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failed.code ?? 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  };
  const succeed = async (...args: string[]): Promise<Run> => {
    const result = await run(...args);
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result;
  };

  const added = await succeed('task', 'add', 'Change value', '--change', '--owner', 'implementer');
  const worktree = /^Worktree {2}(.+)$/m.exec(added.stdout)?.[1];
  assert.ok(worktree, added.stdout);
  const branch = git(worktree, 'symbolic-ref', '--short', 'HEAD');
  writeFileSync(join(root, 'branch'), branch);
  await succeed('task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '--test-reporter=tap', '--input-type=module', '-e',
    "import test from 'node:test'; import assert from 'node:assert/strict'; import * as lib from './lib.mjs'; test('value', () => { assert.equal(typeof lib.value, 'function'); assert.ok([1, 2].includes(lib.value())); });");

  write(worktree, 'lib.mjs', lib(2));
  write(worktree, 'lib.test.mjs', libTest);
  if (overlap) write(worktree, 'notes.txt', notes({ 2: ' (task)' }));
  git(worktree, 'add', '-A');
  git(worktree, 'commit', '-m', 'change value');
  git(worktree, 'push', 'origin', branch);
  await succeed('task', 'run-checks', 'task-1');
  await succeed('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'verified value() returns 2');

  const trunkCommit = (files: Readonly<Record<string, string>>): string => {
    for (const [path, content] of Object.entries(files)) write(repo, path, content);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'trunk change');
    git(repo, 'push', 'origin', 'main');
    git(repo, 'fetch', 'origin');
    return git(repo, 'rev-parse', 'origin/main');
  };
  const commit = (files: Readonly<Record<string, string>>, message: string): string => {
    for (const [path, content] of Object.entries(files)) write(worktree, path, content);
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-m', message);
    git(worktree, 'push', '-f', 'origin', branch);
    return git(worktree, 'rev-parse', 'HEAD');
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
  return { b0, worktree, run, succeed, trunkCommit, commit, update, checkMerge, rereview, git: (...args: string[]) => git(worktree, ...args) };
}

type Task = Awaited<ReturnType<typeof reviewedTask>>;

// Trunk changes a caller (T1), the branch takes it, adds a follow-up commit, and is checked and reviewed again.
async function updatedAndReviewed(task: Task, mode: 'merge' | 'rebase') {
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

for (const mode of ['merge', 'rebase'] as const) {
  test(`a follow-up commit after ${mode} of newer trunk is gated, reviewed and landed against the trunk merge base`, async (t) => {
    const task = await reviewedTask(t);
    const { t1, head, checks } = await updatedAndReviewed(task, mode);
    assert.match(checks.stdout, new RegExp(`Base: ${t1}`));
    assert.ok(checks.stdout.includes(`\`git diff ${t1}...${head}\``), checks.stdout);

    const landed = await task.checkMerge();
    assert.equal(landed.code, 0, `${landed.stdout}\n${landed.stderr}`);
    assert.match(landed.stdout, /^Trunk impact: merge$/m);
    assert.match(landed.stdout, /^- Verdict matches the current head\.$/m);

    const listed = await task.succeed('pr', 'list-reviews', '--json');
    const records = JSON.parse(listed.stdout) as Array<Record<string, unknown>>;
    const record = records.filter((entry) => entry.prRef === '42').at(-1);
    assert.ok(record, listed.stdout);
    assert.equal(record.baseSha, t1);
    assert.equal(record.headSha, head);
  });
}

test('a rebase-required task passes check-merge after rebase, re-checks and a fresh review', async (t) => {
  const task = await reviewedTask(t, true);
  task.trunkCommit({ 'notes.txt': notes({ 9: ' (trunk)' }) });
  const blocked = await task.checkMerge();
  assert.match(blocked.stdout, /^Trunk impact: rebase-required$/m);
  task.update('rebase');
  await task.rereview();
  const landed = await task.checkMerge();
  assert.equal(landed.code, 0, `${landed.stdout}\n${landed.stderr}`);
  assert.match(landed.stdout, /^Trunk impact: merge$/m);
});

test('a content change after the re-review invalidates it', async (t) => {
  const task = await reviewedTask(t);
  await updatedAndReviewed(task, 'merge');
  task.commit({ 'lib.mjs': lib(2, 'export const VALUE_SCALE = 2;\n') }, 'edit after review');
  const status = await task.succeed('task', 'status');
  assert.match(status.stdout, /Patch changed/);
  const stale = await task.checkMerge();
  assert.equal(stale.code, 1, `${stale.stdout}\n${stale.stderr}`);
  assert.match(stale.stderr, /Cannot check merge for task-1 in stage in-progress/);
});

test('trunk moving again after the re-review still reports its impact', async (t) => {
  const callerTask = await reviewedTask(t);
  await updatedAndReviewed(callerTask, 'merge');
  callerTask.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\nexport const quadrupled = () => value() * 4;\n") });
  const impacted = await callerTask.checkMerge();
  assert.equal(impacted.code, 1, `${impacted.stdout}\n${impacted.stderr}`);
  assert.match(impacted.stdout, /^Trunk impact: check-merge-result$/m);
  assert.match(impacted.stdout, /^Changed callers: caller\.mjs$/m);
});

test('trunk moving again with an unrelated file after the re-review still merges', async (t) => {
  const task = await reviewedTask(t);
  await updatedAndReviewed(task, 'merge');
  task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
  const landed = await task.checkMerge();
  assert.equal(landed.code, 0, `${landed.stdout}\n${landed.stderr}`);
  assert.match(landed.stdout, /^Trunk impact: merge$/m);
});

test('a branch that did not take the newer trunk keeps the registered base', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  task.commit({ 'lib.mjs': lib(2, 'export const VALUE_SCALE = 1;\n') }, 'follow-up without updating');
  const checks = await task.succeed('task', 'run-checks', 'task-1');
  assert.match(checks.stdout, new RegExp(`Base: ${task.b0}`));
});
