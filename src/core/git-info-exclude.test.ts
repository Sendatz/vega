import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { computeChangedScope, enterGitCliTurnScope, leaveGitCliTurnScope, tryCommitAllLooseSync, tryIsWorktreeCleanAtHeadSync, tryListWorktreeFilesFast, tryReadLooseCommitTreeSync, tryResolveLooseHeadSync, tryWriteSnapshotTreeAndIndexInProcess, tryWriteSnapshotTreeInProcess } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { withAmbientEnv } from './signing-env.js';

const tracked = 'tracked.txt';
const ignored = 'ignored.txt';
const visible = 'visible.txt';
const rule = 'ignored.txt\n';
const comment = '#gnored.txt\n';
const dirtyStatus = ` M ${tracked}\n?? ${ignored}\n?? ${visible}\n`;

function placeExclude(repo: string, text: string): void {
  const path = join(repo, '.git', 'info', 'exclude');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, 1_700_000_000, 1_700_000_000);
}

function makeDirty(worktree: string): void {
  writeFileSync(join(worktree, tracked), 'one\ntwo\n');
  for (const path of [ignored, visible]) writeFileSync(join(worktree, path), 'one\n');
}

function makeFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-info-exclude-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  for (const dir of [repo, home]) mkdirSync(dir);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
  };
  const run = <T>(action: () => T): T => withAmbientEnv(env, action);
  const git = (cwd: string, ...args: string[]) => tryExecGitSyncInProcess(cwd, args, env);
  const actions = {
    git,
    run,
    status: (cwd: string) => git(cwd, 'status', '--porcelain', '--untracked-files=all'),
    list: (cwd: string, mode: 'tracked' | 'untracked' | 'cached-and-others' = 'untracked') =>
      run(() => tryListWorktreeFilesFast(cwd, mode)),
    snapshot: (cwd: string) => run(() => tryWriteSnapshotTreeInProcess(cwd)),
    commit: (cwd: string) => run(() => tryCommitAllLooseSync(cwd, { message: 'change' })),
  };

  assert.notEqual(git(repo, 'init', '-q', '-b', 'main'), undefined);
  writeFileSync(join(repo, tracked), 'one\n');
  assert.equal(git(repo, 'add', '--', tracked), '');
  assert.equal(git(repo, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base'), '');
  rmSync(join(repo, '.git', 'info'), { recursive: true, force: true });
  enterGitCliTurnScope();
  t.after(leaveGitCliTurnScope);
  return { root, repo, ...actions };
}

function readState(repo: string) {
  return {
    index: readFileSync(join(repo, '.git', 'index')),
    head: readFileSync(join(repo, '.git', 'refs', 'heads', 'main'), 'utf8'),
    objects: readdirSync(join(repo, '.git', 'objects'), { recursive: true }).map(String).sort(),
  };
}

test('rules added after a snapshot apply at once and leave writes to native Git', async (t) => {
  const { root, repo, git, run, status, list, snapshot, commit } = makeFixture(t);
  makeDirty(repo);
  assert.equal(comment.length, rule.length);
  const info = join(repo, '.git', 'info');
  const snapshotIndex = join(root, 'snapshot.index');
  const cases: ReadonlyArray<readonly [string, () => void]> = [
    ['new directory', () => rmSync(info, { recursive: true, force: true })],
    ['new file', () => rmSync(join(info, 'exclude'))],
    ['comment replaced at equal size and time', () => placeExclude(repo, comment)],
  ];
  for (const [label, prepare] of cases) {
    prepare();
    assert.match(await snapshot(repo) ?? '', /^[0-9a-f]{40}$/, label);
    assert.equal(status(repo), dirtyStatus, label);
    const before = readState(repo);

    placeExclude(repo, rule);
    assert.equal(status(repo), undefined, label);
    assert.equal(await list(repo), undefined, label);
    assert.equal(await list(repo, 'cached-and-others'), undefined, label);
    assert.deepEqual(await list(repo, 'tracked'), [tracked], label);
    assert.equal(await snapshot(repo), undefined, label);
    assert.equal(await run(() => tryWriteSnapshotTreeAndIndexInProcess(repo, snapshotIndex)), undefined, label);
    assert.equal(existsSync(snapshotIndex), false, label);
    const scope = await run(() => computeChangedScope(repo));
    assert.deepEqual(scope.changedFiles, [tracked, visible], label);
    assert.deepEqual(scope.changedLines.get(tracked), [{ start: 2, end: 2 }], label);

    placeExclude(repo, comment);
    assert.deepEqual(await list(repo), [ignored, visible], label);
    placeExclude(repo, rule);
    assert.equal(commit(repo), undefined, label);
    assert.equal(git(repo, 'add', '-A'), undefined, label);
    assert.equal(git(repo, 'add', '--', ignored), undefined, label);
    assert.deepEqual(readState(repo), before, label);
  }
});

test('linked worktrees follow shared rules changed after a snapshot in either worktree', async (t) => {
  const { root, repo, git, run, status, list, snapshot } = makeFixture(t);
  const linked = join(root, 'linked');
  const head = run(() => tryResolveLooseHeadSync(repo));
  assert.ok(head !== undefined);
  assert.notEqual(git(repo, 'worktree', 'add', '-q', '--detach', linked, head), undefined);
  for (const worktree of [repo, linked]) makeDirty(worktree);

  for (const [warmed, other] of [[repo, linked], [linked, repo]] as const) {
    placeExclude(repo, comment);
    assert.match(await snapshot(warmed) ?? '', /^[0-9a-f]{40}$/);
    placeExclude(repo, rule);
    for (const worktree of [other, warmed]) {
      assert.equal(status(worktree), undefined);
      assert.equal(await list(worktree), undefined);
      assert.equal(await snapshot(worktree), undefined);
    }
    placeExclude(repo, comment);
    for (const worktree of [other, warmed]) assert.deepEqual(await list(worktree), [ignored, visible]);
  }
});

test('comment-only edits stay in process and cleanup follows the current rules', async (t) => {
  const { repo, git, run, status, list, snapshot, commit } = makeFixture(t);
  makeDirty(repo);
  const tree = await snapshot(repo);
  assert.ok(tree !== undefined);
  for (const text of ['# first\n', '\n# second\r\n', '']) {
    placeExclude(repo, text);
    assert.equal(status(repo), dirtyStatus);
    assert.deepEqual(await list(repo), [ignored, visible]);
    assert.equal(await snapshot(repo), tree);
  }

  placeExclude(repo, rule);
  assert.equal(git(repo, 'clean', '-qfd'), undefined);
  for (const path of [ignored, visible]) assert.equal(existsSync(join(repo, path)), true);

  placeExclude(repo, comment);
  const sha = commit(repo);
  assert.ok(sha !== undefined);
  assert.equal(run(() => tryReadLooseCommitTreeSync(repo, sha)), tree);
  assert.equal(status(repo), '');
  placeExclude(repo, rule);
  assert.equal(run(() => tryIsWorktreeCleanAtHeadSync(repo)), true);

  placeExclude(repo, comment);
  writeFileSync(join(repo, 'extra.txt'), 'one\n');
  assert.equal(git(repo, 'clean', '-qfd'), '');
  assert.equal(existsSync(join(repo, 'extra.txt')), false);
  assert.equal(readFileSync(join(repo, tracked), 'utf8'), 'one\ntwo\n');
});
