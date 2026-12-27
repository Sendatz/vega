import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  computeChangedScope, enterGitCliTurnScope, leaveGitCliTurnScope, tryAddLinkedWorktreeInProcess, tryCommitAllLooseSync,
  tryExecGitSyncInProcess, tryListDirtyWorkingTreePaths, tryListWorkingChangedFilesFast, tryListWorktreeFilesFast,
  tryResolveLooseHeadSync, tryWriteSnapshotTreeAndIndexInProcess, tryWriteSnapshotTreeInProcess,
} from './git.js';
import { withAmbientEnv } from './signing-env.js';

const tracked = 'a/b/tracked.txt';
const ignored = 'a/b/ignored.txt';
const visible = 'visible.txt';
const excluding = '[core]\n\texcludesFile = ../rules\n';
const perWorktree = '[extensions]\n\tworktreeConfig = true\n';

const listUntracked = (repo: string) => tryListWorktreeFilesFast(repo, 'untracked');
const addAll = (repo: string) => tryExecGitSyncInProcess(repo, ['add', '-A']);
const status = (repo: string) => tryExecGitSyncInProcess(repo, ['status', '--porcelain', '--untracked-files=all']);

function place(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, 1_700_000_000, 1_700_000_000);
}

function fill(repo: string): void {
  for (const path of [ignored, visible]) place(join(repo, path), 'one\n');
}

function makeFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-repo-ignore-')));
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
  place(join(root, 'rules'), 'ignored.txt\ntracked.txt\n');
  fill(repo);
  const config = join(repo, '.git', 'config');
  const base = readFileSync(config, 'utf8');
  const run = <T>(action: (repo: string) => T, target = repo): T => withAmbientEnv(env, () => action(target));
  return { root, repo, config, base, run };
}

function stored(repo: string) {
  const gitDir = join(repo, '.git');
  return {
    index: readFileSync(join(gitDir, 'index')),
    head: readFileSync(join(gitDir, 'refs', 'heads', 'main'), 'utf8'),
    objects: readdirSync(join(gitDir, 'objects'), { recursive: true }).map(String).sort(),
  };
}

test('repository exclusions added within one turn leave untracked work to native Git without writes', async (t) => {
  const { root, repo, config, base, run } = makeFixture(t);
  const indexOut = join(root, 'snapshot-index');
  const brief: Readonly<Record<string, (repo: string) => unknown>> = { listUntracked, status, addAll };
  const all: typeof brief = {
    ...brief,
    listAll: (path) => tryListWorktreeFilesFast(path, 'cached-and-others'),
    changed: tryListWorkingChangedFilesFast,
    dirty: tryListDirtyWorkingTreePaths,
    addFile: (path) => tryExecGitSyncInProcess(path, ['add', '--', visible]),
    addFolder: (path) => tryExecGitSyncInProcess(path, ['add', '--', 'a']),
    snapshot: tryWriteSnapshotTreeInProcess,
    snapshotIndex: (path) => tryWriteSnapshotTreeAndIndexInProcess(path, indexOut),
    commit: (path) => tryCommitAllLooseSync(path, { message: 'Save' }),
  };
  place(join(repo, tracked), 'two\n');
  place(join(repo, '.git', 'config.worktree'), excluding);
  const edits: readonly (readonly [string, typeof brief])[] = [
    ['[core] excludesFile = ../rules\n', all],
    ['[user] [core] excludesFile = ../rules\n', brief],
    [excluding, brief],
    ['[include]\n\tpath = rules.inc\n', brief],
    [perWorktree, brief],
  ];
  const before = stored(repo);
  enterGitCliTurnScope();
  try {
    for (const [edit, actions] of edits) {
      place(config, `${base}#${'x'.repeat(edit.length - 2)}\n`);
      assert.deepEqual(await run(listUntracked), [ignored, visible], edit);
      place(config, `${base}${edit}`);
      for (const [name, action] of Object.entries(actions)) {
        assert.equal(await run(action), undefined, `${edit}: ${name}`);
      }
      assert.deepEqual(stored(repo), before, edit);
    }
  } finally {
    leaveGitCliTurnScope();
  }
  assert.equal(existsSync(indexOut), false);
});

test('explicit nested tracked edits are left to native Git when repository exclusions change within one turn', (t) => {
  const { root, repo, config, base, run } = makeFixture(t);
  const add = (...args: string[]) => run((path) => tryExecGitSyncInProcess(path, ['add', ...args]));
  for (const path of [ignored, visible]) rmSync(join(repo, path));
  place(join(root, 'rules'), 'a/\n');
  place(join(repo, tracked), 'two\n');
  place(join(repo, '.git', 'config.worktree'), excluding);
  const before = stored(repo);
  enterGitCliTurnScope();
  try {
    for (const edit of ['[core] excludesFile = ../rules\n', excluding, perWorktree]) {
      place(config, `${base}#${'x'.repeat(edit.length - 2)}\n`);
      assert.equal(run(status), ` M ${tracked}\n`, edit);
      place(config, `${base}${edit}`);
      assert.equal(add('--', tracked), undefined, edit);
      assert.deepEqual(stored(repo), before, edit);
    }
    assert.equal(add('--', 'a'), undefined, 'folder');
    assert.deepEqual(stored(repo), before, 'folder');
    assert.equal(add('-f', '--', tracked), '', 'force');
    place(join(repo, tracked), 'three\n');
    place(config, base);
    assert.equal(add('-A', '--', tracked), '', 'ordinary settings');
    assert.equal(run(status), `M  ${tracked}\n`);
  } finally {
    leaveGitCliTurnScope();
  }
});

test('tracked edits stay visible in process under repository exclusions', async (t) => {
  const { repo, config, base, run } = makeFixture(t);
  for (const path of [ignored, visible]) rmSync(join(repo, path));
  place(join(repo, tracked), 'two\n');
  place(config, `${base}[core] excludesFile = ../rules\n`);
  assert.deepEqual(await run(listUntracked), []);
  assert.deepEqual(await run(tryListWorkingChangedFilesFast), [tracked]);
  assert.equal(run(status), ` M ${tracked}\n`);
  const scope = await run((path) => computeChangedScope(path));
  assert.deepEqual(scope.changedFiles, [tracked]);
  assert.deepEqual(scope.changedLines.get(tracked), [{ start: 1, end: 1 }]);
});

test('only an active worktree exclusion hands linked worktree discovery to native Git', async (t) => {
  const { root, repo, config, base, run } = makeFixture(t);
  const linked = join(root, 'linked');
  const sha = run(tryResolveLooseHeadSync) ?? '';
  assert.equal(await run((path) => tryAddLinkedWorktreeInProcess(path, linked, null, sha)), true);
  fill(linked);
  const active = join(repo, '.git', 'worktrees', 'linked', 'config.worktree');
  place(active, excluding);
  assert.deepEqual(await run(listUntracked, linked), [ignored, visible], 'inactive');
  place(config, `${base}${perWorktree}`);
  assert.equal(await run(listUntracked, linked), undefined, 'active');
  assert.equal(run(addAll, linked), undefined, 'active staging');
  assert.deepEqual(await run(listUntracked), [ignored, visible], 'primary');
  place(active, '[user]\n\tname = test\n');
  assert.deepEqual(await run(listUntracked, linked), [ignored, visible], 'unrelated setting');
  rmSync(active);
  mkdirSync(active);
  assert.equal(await run(listUntracked, linked), undefined, 'directory');
});

test('ordinary repository settings keep untracked staging and commits in process', async (t) => {
  const { repo, config, base, run } = makeFixture(t);
  place(config, `${base}[user]\n\tname = test\n`);
  assert.equal(run(status), `?? ${ignored}\n?? ${visible}\n`);
  assert.match(await run(tryWriteSnapshotTreeInProcess) ?? '', /^[0-9a-f]{40}$/);
  assert.equal(run(addAll), '');
  assert.equal(run(status), `A  ${ignored}\nA  ${visible}\n`);
  assert.match(run((path) => tryCommitAllLooseSync(path, { message: 'Save' })) ?? '', /^[0-9a-f]{40}$/);
  assert.equal(run(status), '');
  assert.equal(existsSync(join(repo, ignored)), true);
});
