import assert from 'node:assert/strict';
import { lstatSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { entryPoints, env, listing, makeRepo, numbered, type Entry } from './git-linked-tree.test.fixture.js';
import { tryAddLinkedWorktreeInProcess, tryExecGitSyncInProcess } from './git.js';
import { withAmbientEnv } from './signing-env.js';

const posix = process.platform !== 'win32';

test('sync and async linked checkouts write the same nested files and a valid index', async (t) => {
  const { root, repo, blob, tree, commit, branchFile } = makeRepo(t);
  const deep = tree([posix ? '100755' : '100644', 'run.sh', blob('run\n')]);
  const link: readonly Entry[] = posix ? [['120000', 'link', blob('dir/note.txt')]] : [];
  const sha = commit(tree(
    ['100644', 'a.txt', blob('a\n')],
    ['40000', 'dir', tree(['40000', 'deep', deep], ['100644', 'note.txt', blob('note\n')])],
    ...link,
  ));
  writeFileSync(branchFile('main'), `${sha}\n`);

  for (const [name, add] of Object.entries(entryPoints)) {
    const dest = join(root, name);
    assert.equal(await add(repo, dest, `topic-${name}`, sha), true, name);
    assert.deepEqual(listing(dest), [
      '.git', 'a.txt', 'dir', 'dir/deep', 'dir/deep/run.sh', 'dir/note.txt', ...(posix ? ['link'] : []),
    ], name);
    assert.equal(readFileSync(join(dest, 'a.txt'), 'utf8'), 'a\n', name);
    assert.equal(readFileSync(join(dest, 'dir', 'note.txt'), 'utf8'), 'note\n', name);
    assert.equal(readFileSync(join(dest, 'dir', 'deep', 'run.sh'), 'utf8'), 'run\n', name);
    if (posix) {
      assert.notEqual(lstatSync(join(dest, 'dir', 'deep', 'run.sh')).mode & 0o100, 0, name);
      assert.equal(readlinkSync(join(dest, 'link')), 'dir/note.txt', name);
    }
    const admin = join(repo, '.git', 'worktrees', name);
    assert.equal(readFileSync(join(admin, 'HEAD'), 'utf8'), `ref: refs/heads/topic-${name}\n`);
    assert.equal(readFileSync(branchFile(`topic-${name}`), 'utf8'), `${sha}\n`);
    const index = readFileSync(join(admin, 'index'));
    rmSync(join(admin, 'index'));
    assert.notEqual(tryExecGitSyncInProcess(dest, ['add', '-A'], env), undefined, name);
    assert.deepEqual(readFileSync(join(admin, 'index')), index, name);
  }
});

test('sync and async linked checkouts refuse unsupported trees before creating anything', async (t) => {
  const { root, repo, blob, tree, commit, branchFile } = makeRepo(t);
  const file = blob('file\n');
  const emptyTree = tree();
  const nested = (...entries: readonly Entry[]): string =>
    commit(tree(['100644', 'keep.txt', file], ['40000', 'nested', tree(...entries)]));
  const valid = nested(['100644', 'file.txt', file]);
  const unsupported = Object.entries({
    submodule: nested(['160000', 'module', valid]),
    'ignore file': nested(['100644', '.gitignore', file]),
    'attributes file': nested(['100644', '.gitattributes', file]),
    'case collision': nested(['100644', 'README', file], ['100644', 'Readme', file]),
    'parent path': nested(['100644', '..', file]),
    'missing blob': nested(['100644', 'gone.txt', '1'.repeat(40)]),
    'empty symlink': nested(['120000', 'link', blob('')]),
    'too many files': nested(...numbered('100644', 'f', 64, file)),
    'too many directories': nested(...numbered('40000', 'd', 127, emptyTree)),
  });
  writeFileSync(branchFile('main'), `${valid}\n`);

  for (const [name, add] of Object.entries(entryPoints)) {
    const dest = join(root, name);
    const before = listing(root);
    for (const [label, sha] of unsupported) {
      assert.equal(await add(repo, dest, `topic-${name}`, sha), false, `${name}: ${label}`);
      assert.deepEqual(listing(root), before, `${name}: ${label}`);
    }
    assert.equal(await add(repo, dest, `topic-${name}`, valid), true, name);
    assert.deepEqual(listing(dest), ['.git', 'keep.txt', 'nested', 'nested/file.txt'], name);
  }
});

test('async linked checkout of an existing branch prepares its tip instead of the given base', async (t) => {
  const { root, repo, blob, tree, commit, branchFile } = makeRepo(t);
  const base = commit(tree(['100644', 'a.txt', blob('base\n')]));
  const tip = commit(tree(['100644', 'a.txt', blob('tip\n')]));
  const blocked = commit(tree(['100644', '.gitignore', blob('ignored\n')]));
  for (const [name, sha] of Object.entries({ main: base, ready: tip, blocked })) writeFileSync(branchFile(name), `${sha}\n`);
  const dest = join(root, 'linked');
  const addExisting = (branch: string): Promise<boolean> =>
    withAmbientEnv(env, () => tryAddLinkedWorktreeInProcess(repo, dest, branch, base, { existingBranch: true }));

  const before = listing(root);
  assert.equal(await addExisting('blocked'), false);
  assert.deepEqual(listing(root), before);
  assert.equal(readFileSync(branchFile('blocked'), 'utf8'), `${blocked}\n`);

  assert.equal(await addExisting('ready'), true);
  assert.equal(readFileSync(join(dest, 'a.txt'), 'utf8'), 'tip\n');
  assert.equal(readFileSync(join(repo, '.git', 'worktrees', 'linked', 'HEAD'), 'utf8'), 'ref: refs/heads/ready\n');
  assert.equal(readFileSync(branchFile('ready'), 'utf8'), `${tip}\n`);
});
