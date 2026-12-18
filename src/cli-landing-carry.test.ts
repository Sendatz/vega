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

function commitPatchId(cwd: string, head: string): string {
  const patch = execFileSync('git', ['show', '--format=', '--no-ext-diff', head], {
    cwd,
    env: gitEnv,
    encoding: 'utf8',
  });
  return execFileSync('git', ['patch-id', '--stable'], { cwd, env: gitEnv, input: patch, encoding: 'utf8' })
    .trim()
    .split(/\s+/)[0] ?? '';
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
const respond = (value) => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
const is = (...expected) => args.length === expected.length && expected.every((value, index) => args[index] === value);
if (args[0] === 'api' && args.at(-2) === '--hostname' && args.at(-1) === 'github.com') {
  const requiredCiFixture = (${requiredCiFixture.toString()});
  const response = requiredCiFixture(args, { repo: 'lab/repo', branch: 'main', head, trunk });
  if (response !== undefined) respond(response);
}
if (is('repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url')) {
  respond({ defaultBranchRef: { name: 'main', target: { oid: trunk } }, nameWithOwner: 'lab/repo', url: 'https://github.com/lab/repo' });
}
if (is('pr', 'view', branch, '--json', 'number,state,headRefOid')) {
  respond({ number: 42, state: 'OPEN', headRefOid: head });
}
if (is('pr', 'view', branch, '--json', 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup')) {
  respond({ number: 42, state: 'OPEN', headRefOid: head, mergedAt: null, mergeCommit: null,
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }] });
}
if (is('pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid')) {
  respond({ state: 'OPEN', mergedAt: null, baseRefName: 'main', headRefOid: head, baseRefOid: trunk });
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
  return {
    b0,
    repo,
    worktree,
    run,
    succeed,
    trunkCommit,
    commit,
    update,
    checkMerge,
    rereview,
    git: (...args: string[]) => git(worktree, ...args),
    repoGit: (...args: string[]) => git(repo, ...args),
    repoWrite: (path: string, content: string) => write(repo, path, content),
  };
}


test('a carried verdict stays pinned and valid on two observations after unrelated trunk movement', async (t) => {
  const task = await reviewedTask(t);
  const before = await task.succeed('task', 'status', '--json');
  const beforeItems = JSON.parse(before.stdout) as { items: Array<{ gate?: { headSha: string } }> };
  const originalGateHead = beforeItems.items[0]?.gate?.headSha;
  assert.ok(originalGateHead);
  task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
  task.update('merge');

  for (let index = 0; index < 2; index += 1) {
    const observed = await task.checkMerge();
    assert.equal(observed.code, 0, `${observed.stdout}\n${observed.stderr}`);
    assert.match(observed.stdout, /^Trunk impact: merge$/m);
    assert.match(observed.stdout, /Verdict carried by stable patch ID/);
  }
  const after = await task.succeed('task', 'status', '--json');
  const afterItems = JSON.parse(after.stdout) as { items: Array<{ stage: string; rebases: number; gate?: { headSha: string } }> };
  assert.equal(afterItems.items[0]?.stage, 'review-passed');
  assert.equal(afterItems.items[0]?.rebases, 1);
  assert.equal(afterItems.items[0]?.gate?.headSha, originalGateHead);
});

test('a second review for the same PR on another head invalidates the pinned gate', async (t) => {
  const task = await reviewedTask(t);
  const original = await task.checkMerge();
  assert.equal(original.code, 0, `${original.stdout}\n${original.stderr}`);

  const originalHead = task.git('rev-parse', 'HEAD');
  task.repoGit('checkout', '-b', 'alternate', task.b0);
  task.repoWrite('caller.mjs', caller("export const tripled = () => value() * 3;\n"));
  task.repoGit('add', 'caller.mjs');
  task.repoGit('commit', '-m', 'change caller');
  const alternateBase = task.repoGit('rev-parse', 'HEAD');
  task.repoGit('cherry-pick', originalHead);
  const alternateHead = task.repoGit('rev-parse', 'HEAD');
  assert.equal(commitPatchId(task.repo, alternateHead), commitPatchId(task.repo, originalHead));
  task.repoGit('checkout', '--detach', alternateHead);

  const recorded = await task.succeed(
    'pr', 'record-review', '--pr', 'work:task-1', '--owner', 'implementer', '--verifier', 'second-verifier',
    '--decision', 'pass', '--summary', 'reviewed a different head', '--evidence', 'reviewed alternate head',
    '--head', alternateHead, '--base', alternateBase,
  );
  assert.match(recorded.stdout, /Recorded pass verdict for work:task-1/);
  task.repoGit('checkout', 'main');

  for (let index = 0; index < 2; index += 1) {
    const observed = await task.checkMerge();
    assert.equal(observed.code, 1, `${observed.stdout}\n${observed.stderr}`);
    assert.doesNotMatch(observed.stdout, /^Trunk impact: merge$/m);
  }
  const after = await task.succeed('task', 'status', '--json');
  const items = JSON.parse(after.stdout) as { items: Array<{ stage: string; rebases: number }> };
  assert.equal(items.items[0]?.stage, 'in-progress');
  assert.equal(items.items[0]?.rebases, 0);
});

test('a carried verdict is withheld when incorporated trunk changed a tested caller', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  task.update('merge');

  for (let index = 0; index < 2; index += 1) {
    const observed = await task.checkMerge();
    assert.equal(observed.code, 1, `${observed.stdout}\n${observed.stderr}`);
    assert.match(`${observed.stdout}\n${observed.stderr}`, /Fresh independent verification is required|in stage in-progress/);
  }
  const status = await task.succeed('task', 'status', '--json');
  const items = JSON.parse(status.stdout) as { items: Array<{ stage: string; rebases: number }> };
  assert.equal(items.items[0]?.stage, 'in-progress');
  assert.equal(items.items[0]?.rebases, 0);
  await task.rereview();
  const reviewed = await task.checkMerge();
  assert.equal(reviewed.code, 0, `${reviewed.stdout}\n${reviewed.stderr}`);
  assert.match(reviewed.stdout, /^Trunk impact: merge$/m);
});

test('a carried verdict is withheld after the branch content changes', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
  task.update('merge');
  task.commit({ 'lib.mjs': lib(3) }, 'change after carry');

  for (let index = 0; index < 2; index += 1) {
    const observed = await task.checkMerge();
    assert.equal(observed.code, 1, `${observed.stdout}\n${observed.stderr}`);
  }
  const status = await task.succeed('task', 'status', '--json');
  const items = JSON.parse(status.stdout) as { items: Array<{ stage: string; rebases: number }> };
  assert.equal(items.items[0]?.stage, 'in-progress');
  assert.equal(items.items[0]?.rebases, 0);
});

test('a carried verdict is withheld when trunk changes policy', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ '.svega.json': '{"policyPreset":"off"}\n' });
  task.update('merge');

  const observed = await task.checkMerge();
  assert.equal(observed.code, 1, `${observed.stdout}\n${observed.stderr}`);
  const status = await task.succeed('task', 'status', '--json');
  const items = JSON.parse(status.stdout) as { items: Array<{ stage: string; rebases: number }> };
  assert.equal(items.items[0]?.stage, 'in-progress');
  assert.equal(items.items[0]?.rebases, 0);
});

test('a reviewed verdict is withheld when the bound worktree checks out a different HEAD', async (t) => {
  for (const scenario of ['after-carry', 'without-carry', 'carry-without-remote-update'] as const) {
    await t.test(scenario, async (subtest) => {
      const task = await reviewedTask(subtest);
      if (scenario !== 'without-carry') {
        task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
        task.update('rebase');
        const carried = await task.checkMerge();
        assert.equal(carried.code, 0, `${carried.stdout}\n${carried.stderr}`);
        assert.match(carried.stdout, /^Trunk impact: merge$/m);
      }

      task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
      task.git('checkout', '--detach', 'HEAD');
      task.git('merge', '--no-edit', 'origin/main');
      if (scenario !== 'carry-without-remote-update') {
        task.git('push', 'origin', 'HEAD:refs/heads/svega/task-1');
      }

      for (let index = 0; index < 2; index += 1) {
        const observed = await task.checkMerge();
        assert.equal(observed.code, 1, `${observed.stdout}\n${observed.stderr}`);
        assert.match(`${observed.stdout}\n${observed.stderr}`, /Fresh independent verification is required|in stage in-progress/);
        assert.doesNotMatch(observed.stdout, /^Trunk impact: merge$/m);
        const next = await task.run('task', 'next', 'task-1', '--trunk', 'origin/main');
        assert.doesNotMatch(next.stdout, /svega task merge task-1/);
      }

      const status = await task.succeed('task', 'status', '--json');
      const items = JSON.parse(status.stdout) as { items: Array<{ stage: string }> };
      assert.equal(items.items[0]?.stage, 'in-progress');
    });
  }
});

test('a detached checkout of the bound task head keeps its verdict valid', async (t) => {
  const task = await reviewedTask(t);
  task.git('checkout', '--detach', 'HEAD');

  const observed = await task.checkMerge();
  assert.equal(observed.code, 0, `${observed.stdout}\n${observed.stderr}`);
  assert.match(observed.stdout, /^Trunk impact: merge$/m);
});
