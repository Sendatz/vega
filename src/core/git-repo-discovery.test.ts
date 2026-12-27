import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  clearSyncTurnGitCache, computeChangedScope, tryExecGitSyncInProcess, tryListWorkingChangedFilesFast, tryListWorktreeFilesFast,
  tryWriteSnapshotTreeAndIndexInProcess, tryWriteSnapshotTreeInProcess,
} from './git.js';
import { withAmbientEnv } from './signing-env.js';

const tracked = 'a/tracked.txt';
const ignored = 'a/ignored.txt';
const visible = 'visible.txt';
const excluding = '[core] excludesFile = ../rules\n';
const extension = '[extensions]\n\tworktreeConfig = true\n';

function place(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, 1_700_000_000, 1_700_000_000);
}

function makeFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-repo-discovery-')));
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
  const git = (...args: string[]) => tryExecGitSyncInProcess(repo, args, env);
  assert.notEqual(git('init', '-q', '-b', 'main'), undefined);
  place(join(repo, tracked), 'one\n');
  assert.equal(git('add', '--', tracked), '');
  assert.equal(git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base'), '');
  place(join(repo, tracked), 'one\ntwo\n');
  for (const path of [ignored, visible]) place(join(repo, path), 'one\n');
  place(join(root, 'rules'), 'ignored.txt\n');
  const config = join(repo, '.git', 'config');
  const snapshotIndex = join(root, 'snapshot.index');
  return {
    repo,
    config,
    base: readFileSync(config, 'utf8'),
    worktreeConfig: join(repo, '.git', 'config.worktree'),
    snapshotIndex,
    status: () => git('status', '--porcelain', '-z', '--untracked-files=all'),
    list: (mode: 'untracked' | 'cached-and-others' = 'untracked') =>
      withAmbientEnv(env, () => tryListWorktreeFilesFast(repo, mode)),
    changed: () => withAmbientEnv(env, () => tryListWorkingChangedFilesFast(repo)),
    scope: () => withAmbientEnv(env, () => computeChangedScope(repo)),
    tree: () => withAmbientEnv(env, () => tryWriteSnapshotTreeInProcess(repo)),
    treeAndIndex: () => withAmbientEnv(env, () => tryWriteSnapshotTreeAndIndexInProcess(repo, snapshotIndex)),
    stored: () => ({
      index: readFileSync(join(repo, '.git', 'index')),
      objects: readdirSync(join(repo, '.git', 'objects'), { recursive: true }).map(String).sort(),
    }),
  };
}

test('an exclusion setting added by an edit of equal length and time leaves discovery to native Git', async (t) => {
  const fixture = makeFixture(t);
  const { config, base, list, changed, status, tree, treeAndIndex, stored } = fixture;
  place(fixture.worktreeConfig, excluding);
  for (const edit of [excluding, '[user] [core] excludesFile = ../rules\n', extension]) {
    place(config, `${base}#${'x'.repeat(edit.length - 2)}\n`);
    assert.deepEqual(await list(), [ignored, visible], edit);
    assert.match(await tree() ?? '', /^[0-9a-f]{40}$/, edit);

    const before = stored();
    place(config, `${base}${edit}`);
    assert.equal(await list(), undefined, edit);
    assert.equal(await list('cached-and-others'), undefined, edit);
    assert.equal(await changed(), undefined, edit);
    assert.equal(status(), undefined, edit);
    for (const write of [tree, treeAndIndex]) {
      assert.equal(await write(), undefined, edit);
      clearSyncTurnGitCache();
      assert.equal(await write(), undefined, `${edit} after a reset`);
    }
    assert.deepEqual(stored(), before, edit);
    assert.equal(existsSync(fixture.snapshotIndex), false, edit);
  }
});

test('worktree settings affect discovery only when the extension enables them', async (t) => {
  const { config, base, worktreeConfig, list, tree, treeAndIndex } = makeFixture(t);
  place(worktreeConfig, excluding);
  assert.deepEqual(await list(), [ignored, visible]);
  const treeSha = await tree();
  assert.match(treeSha ?? '', /^[0-9a-f]{40}$/);
  assert.equal(await treeAndIndex(), treeSha);

  place(config, `${base}${extension}`);
  place(worktreeConfig, '[user]\n\tname = test\n');
  assert.deepEqual(await list(), [ignored, visible]);
  rmSync(worktreeConfig);
  assert.deepEqual(await list(), [ignored, visible]);
  mkdirSync(worktreeConfig);
  assert.equal(await list(), undefined);
});

test('tracked changes stay in process beside an exclusion setting', async (t) => {
  const { repo, config, base, list, scope, status, tree, treeAndIndex } = makeFixture(t);
  for (const path of [ignored, visible]) rmSync(join(repo, path));
  place(config, `${base}${excluding}`);
  assert.deepEqual(await list(), []);
  assert.equal(status(), ` M ${tracked}\0`);
  const { changedFiles, changedLines } = await scope();
  assert.deepEqual(changedFiles, [tracked]);
  assert.deepEqual([...changedLines], [[tracked, [{ start: 2, end: 2 }]]]);
  const treeSha = await tree();
  assert.match(treeSha ?? '', /^[0-9a-f]{40}$/);
  assert.equal(await treeAndIndex(), treeSha);
});
