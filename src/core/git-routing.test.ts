import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { execFixtureGit } from './git-setup.test.fixture.js';
import {
  execGit, fastGitKind, gitWorktreeRootSync, readRemoteOriginUrlSync, resolveLocalGitDirs, tryAddLinkedWorktreeInProcess,
  tryCommitAllLooseSync, tryExecGitInProcess, tryExecGitResultInProcess, tryRemoveLinkedWorktreeSync,
  trySafeDeleteLooseBranchInProcess, tryWriteSnapshotTreeAndIndexInProcess, tryWriteSnapshotTreeInProcess,
} from './git.js';
import { withAmbientEnv } from './signing-env.js';

const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
const prefixes: readonly (readonly string[])[] = [
  [], ['-c', 'core.hooksPath=/dev/null'], ['-C', '.'], ['--no-optional-locks'], ['--no-replace-objects'],
  ['--no-replace-objects', '-c', 'gc.auto=0', '-C', '.', '--no-optional-locks'],
];

function createRepo(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-git-routing-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? process.env.Path, HOME: root,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
  };
  const git = (...args: string[]) => execFixtureGit(repo, [...identity, ...args]).trim();
  const commit = (path: string, content: string) => {
    writeFileSync(join(repo, path), content);
    git('add', path);
    git('commit', '-qm', path);
    return git('rev-parse', 'HEAD');
  };
  execFixtureGit(root, ['init', '--template=', '-qb', 'main', repo]);
  const base = commit('tracked.txt', 'base\n');
  git('switch', '-qc', 'topic');
  commit('note.txt', 'tracked note\n');
  git('switch', '-q', 'main');
  return { root, repo, env, git, base };
}

test('only named reads and required writes may run in process', () => {
  const kinds: Readonly<Record<string, readonly string[]>> = {
    read: [
      'rev-parse merge', 'status --porcelain', 'merge-base reset clean', 'diff -- checkout', 'cat-file blob rm', 'show HEAD:merge',
      'ls-tree HEAD', 'ls-files -z', 'for-each-ref', 'log', 'config user.email', 'config --get remote.origin.url',
      'config --get-all remote.origin.url', 'config --type=bool --get core.bare', 'symbolic-ref HEAD',
      'symbolic-ref --quiet --short HEAD', 'branch --show-current', 'branch --list merge', 'worktree list --porcelain -z',
    ],
    write: [
      'add merge', 'commit -m merge', 'read-tree HEAD', 'push origin main', 'branch -D -- merge', 'branch -d merge',
      'worktree add ../merge', 'worktree remove merge',
    ],
    none: [
      '--literal-pathspecs diff', 'config user.name Ada', 'config --unset user.name', 'config --global user.name', 'config --list',
      'symbolic-ref HEAD refs/heads/topic', 'symbolic-ref --delete HEAD', 'branch', 'branch topic', 'branch -m topic',
      'branch --set-upstream-to=main', 'branch --list -D topic', 'worktree', 'worktree prune', 'worktree move a b', 'init',
      'tag v1', 'update-index --refresh', 'hash-object -w a', 'fetch origin', 'clone a b', 'rev-list HEAD', 'gc', 'Status',
    ],
  };
  for (const [kind, commands] of Object.entries(kinds)) {
    for (const command of commands) {
      for (const prefix of prefixes) {
        assert.equal(fastGitKind([...prefix, ...command.split(' ')]) ?? 'none', kind, [...prefix, command].join(' '));
      }
    }
  }
  for (const args of [[], ['-c'], ['-C'], ['-C', 'status'], ['-c', 'status', 'merge']]) assert.equal(fastGitKind(args), undefined);
});

test('commands that move or remove files are refused and leave a local note alone', async (t) => {
  const { repo, env, base } = createRepo(t);
  writeFileSync(join(repo, 'note.txt'), 'local note\n');
  const state = () => ['.git/HEAD', '.git/refs/heads/main', '.git/index', 'tracked.txt', 'note.txt']
    .map((path) => readFileSync(join(repo, path), 'base64'));
  const before = state();
  for (const command of [
    'merge topic', 'cherry-pick topic', 'reset --hard topic', 'rebase topic', 'clean -fd', 'mv tracked.txt moved.txt',
    'rm tracked.txt', 'checkout topic', 'switch main', 'restore tracked.txt',
  ]) {
    for (const prefix of prefixes) {
      const args = [...prefix, ...command.split(' ')];
      assert.equal(await withAmbientEnv(env, () => tryExecGitInProcess(repo, args)), undefined, args.join(' '));
      assert.equal(tryExecGitResultInProcess(repo, args, env), undefined, args.join(' '));
    }
    assert.deepEqual(state(), before, command);
  }
  assert.equal(tryExecGitResultInProcess(repo, ['add', 'note.txt'], env), undefined);
  assert.deepEqual(state(), before);
  assert.equal(await withAmbientEnv(env, () => execGit(repo, ['-C', '.', 'rev-parse', 'HEAD'])), `${base}\n`);
  assert.equal(tryExecGitResultInProcess(repo, ['merge-base', 'main', 'topic'], env)?.stdout, `${base}\n`);

  const calls: unknown[] = [];
  const runner = async (cwd: string, args: readonly string[]) => {
    calls.push([cwd, args]);
    return 'native';
  };
  assert.equal(await execGit(repo, ['-C', '.', 'reset', '--hard', 'topic'], { runner }), 'native');
  assert.deepEqual(calls, [[repo, ['-C', '.', 'reset', '--hard', 'topic']]]);
});

test('SVEGA_NATIVE_GIT turns off fast reads and direct writes but keeps root inspection', async (t) => {
  const { root, repo, env, git, base } = createRepo(t);
  const linked = join(root, 'linked');
  git('worktree', 'add', '-q', '-b', 'linked', linked, base);
  git('branch', 'stale');
  const native = { ...env, SVEGA_NATIVE_GIT: '1' };
  const head = ['rev-parse', 'HEAD'];
  assert.equal(tryExecGitResultInProcess(repo, head, env)?.exitCode, 0);
  assert.equal(tryExecGitResultInProcess(repo, head, native), undefined);
  await withAmbientEnv(native, async () => {
    assert.equal(tryExecGitResultInProcess(repo, head, env), undefined);
    assert.equal(await tryExecGitInProcess(repo, head), undefined);
    assert.equal(await tryExecGitInProcess(repo, ['add', '.']), undefined);
    assert.equal(await resolveLocalGitDirs(repo), undefined);
    assert.equal(readRemoteOriginUrlSync(repo), undefined);
    assert.equal(tryCommitAllLooseSync(repo, { message: 'refused', allowEmpty: true }), undefined);
    assert.equal(await tryWriteSnapshotTreeInProcess(repo), undefined);
    assert.equal(await tryAddLinkedWorktreeInProcess(repo, join(root, 'other'), 'other', base), false);
    assert.equal(tryRemoveLinkedWorktreeSync(repo, linked, { force: true }), false);
    assert.equal(await trySafeDeleteLooseBranchInProcess(repo, 'stale'), false);
    assert.equal(withAmbientEnv(env, () => gitWorktreeRootSync(repo)), repo);
    assert.equal(gitWorktreeRootSync(repo), undefined);
  });
  assert.deepEqual([linked, join(root, 'other'), join(repo, '.git/refs/heads/stale')].map((path) => existsSync(path)), [true, false, true]);
  assert.equal(git('rev-parse', 'HEAD'), base);
});

test('a write that fails after it started reports its own error instead of trying again', async (t) => {
  const { repo, env, base } = createRepo(t);
  const headFile = join(repo, '.git', 'HEAD');
  const objects = () => readdirSync(join(repo, '.git', 'objects'), { recursive: true }).length;
  const before = objects();
  mkdirSync(join(repo, '.git', 'refs', 'heads', 'blocked'));
  writeFileSync(headFile, 'ref: refs/heads/blocked\n');
  await assert.rejects(withAmbientEnv(env, () => execGit(repo, [...identity, 'commit', '-qm', 'blocked'])), { syscall: 'open' });
  assert.ok(objects() > before);
  writeFileSync(headFile, 'ref: refs/heads/main\n');
  assert.equal(await withAmbientEnv(env, () => execGit(repo, ['rev-parse', 'HEAD'])), `${base}\n`);
  await assert.rejects(withAmbientEnv(env, () => tryWriteSnapshotTreeAndIndexInProcess(repo, repo)), { syscall: 'open' });
});
