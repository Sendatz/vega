import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import { tryAddLinkedWorktreeInProcess, tryExecGitSyncInProcess } from './git.js';
import { withAmbientEnv } from './signing-env.js';

type Entry = readonly [mode: string, name: string, oid: string];

const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};
const posix = process.platform !== 'win32';

const entryPoints = [
  {
    name: 'sync',
    add: async (repo: string, dest: string, branch: string, sha: string): Promise<boolean> =>
      tryExecGitSyncInProcess(repo, ['worktree', 'add', '-q', '-b', branch, dest, sha], env) === '',
  },
  {
    name: 'async',
    add: (repo: string, dest: string, branch: string, sha: string): Promise<boolean> =>
      withAmbientEnv(env, () => tryAddLinkedWorktreeInProcess(repo, dest, branch, sha)),
  },
];

function listing(root: string): readonly string[] {
  return readdirSync(root, { recursive: true, encoding: 'utf8' }).map((path) => path.replaceAll('\\', '/')).sort();
}

function numbered(mode: string, prefix: string, count: number, oid: string): readonly Entry[] {
  return Array.from({ length: count }, (_, i): Entry => [mode, `${prefix}${String(i).padStart(3, '0')}`, oid]);
}

function makeRepo(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-linked-tree-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  assert.equal(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main'], env), '');
  const put = (kind: string, body: Buffer): string => {
    const payload = Buffer.concat([Buffer.from(`${kind} ${body.length}\0`), body]);
    const oid = createHash('sha1').update(payload).digest('hex');
    const bucket = join(repo, '.git', 'objects', oid.slice(0, 2));
    mkdirSync(bucket, { recursive: true });
    writeFileSync(join(bucket, oid.slice(2)), deflateSync(payload));
    return oid;
  };
  const blob = (text: string): string => put('blob', Buffer.from(text));
  const tree = (...entries: readonly Entry[]): string => put('tree', Buffer.concat(
    entries.flatMap(([mode, name, oid]) => [Buffer.from(`${mode} ${name}\0`), Buffer.from(oid, 'hex')]),
  ));
  const who = 'Test <test@example.invalid> 0 +0000';
  const commit = (treeOid: string): string =>
    put('commit', Buffer.from(`tree ${treeOid}\nauthor ${who}\ncommitter ${who}\n\nfixture\n`));
  const branchFile = (name: string): string => join(repo, '.git', 'refs', 'heads', name);
  return { root, repo, blob, tree, commit, branchFile };
}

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

  for (const { name, add } of entryPoints) {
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
  const atLimit = nested(...numbered('40000', 'd', 126, emptyTree), ...numbered('100644', 'f', 63, file));
  const unsupported = Object.entries({
    submodule: nested(['160000', 'module', atLimit]),
    'ignore file': nested(['100644', '.gitignore', file]),
    'attributes file': nested(['100644', '.gitattributes', file]),
    'case collision': nested(['100644', 'README', file], ['100644', 'Readme', file]),
    'parent path': nested(['100644', '..', file]),
    'missing blob': nested(['100644', 'gone.txt', '1'.repeat(40)]),
    'empty symlink': nested(['120000', 'link', blob('')]),
    'too many files': nested(...numbered('100644', 'f', 64, file)),
    'too many directories': nested(...numbered('40000', 'd', 127, emptyTree)),
  });
  writeFileSync(branchFile('main'), `${atLimit}\n`);

  for (const { name, add } of entryPoints) {
    const dest = join(root, name);
    const before = listing(root);
    for (const [label, sha] of unsupported) {
      assert.equal(await add(repo, dest, `topic-${name}`, sha), false, `${name}: ${label}`);
      assert.deepEqual(listing(root), before, `${name}: ${label}`);
    }
    assert.equal(await add(repo, dest, `topic-${name}`, atLimit), true, name);
    assert.equal(listing(join(dest, 'nested')).length, 189, name);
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
