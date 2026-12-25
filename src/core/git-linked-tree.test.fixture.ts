import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import { tryAddLinkedWorktreeInProcess, tryExecGitSyncInProcess } from './git.js';
import { withAmbientEnv } from './signing-env.js';

export type Entry = readonly [mode: string, name: string, oid: string];

export const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

export const entryPoints = {
  sync: async (repo: string, dest: string, branch: string, sha: string): Promise<boolean> =>
    tryExecGitSyncInProcess(repo, ['worktree', 'add', '-q', '-b', branch, dest, sha], env) === '',
  async: (repo: string, dest: string, branch: string, sha: string): Promise<boolean> =>
    withAmbientEnv(env, () => tryAddLinkedWorktreeInProcess(repo, dest, branch, sha)),
};

export function listing(root: string): readonly string[] {
  return readdirSync(root, { recursive: true, encoding: 'utf8' }).map((path) => path.replaceAll('\\', '/')).sort();
}

export function numbered(mode: string, prefix: string, count: number, oid: string): readonly Entry[] {
  return Array.from({ length: count }, (_, i): Entry => [mode, `${prefix}${String(i).padStart(3, '0')}`, oid]);
}

export function makeRepo(t: TestContext) {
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

export async function assertMaximumCheckoutAfterRefusals(
  t: TestContext,
  entryPoint: keyof typeof entryPoints,
): Promise<void> {
  const { root, repo, blob, tree, commit, branchFile } = makeRepo(t);
  const add = entryPoints[entryPoint];
  const keep = blob('keep\n');
  const shared = blob('shared\n');
  const emptyTree = tree();
  const nested = (...entries: readonly Entry[]): string =>
    commit(tree(['100644', 'keep.txt', keep], ['40000', 'nested', tree(...entries)]));
  const directories = numbered('40000', 'd', 126, emptyTree);
  const files: readonly Entry[] = [
    ...numbered('100644', 'f', 62, shared),
    ['100644', 'f062', blob('last\n')],
  ];
  const maximum = nested(...directories, ...files);
  const oversized = Object.entries({
    '65 files': nested(...numbered('100644', 'f', 64, shared)),
    '129 directories': nested(...numbered('40000', 'd', 127, emptyTree)),
  });
  writeFileSync(branchFile('main'), `${maximum}\n`);

  const dest = join(root, 'linked');
  const before = listing(root);
  for (const [label, sha] of oversized) {
    assert.equal(await add(repo, dest, 'topic', sha), false, label);
    assert.deepEqual(listing(root), before, label);
  }
  assert.equal(await add(repo, dest, 'topic', maximum), true);

  const written = readdirSync(dest, { recursive: true, withFileTypes: true });
  const paths = (kind: 'isDirectory' | 'isFile'): readonly string[] => written
    .filter((entry) => entry[kind]())
    .map((entry) => relative(dest, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .sort();
  const inNested = (entries: readonly Entry[]): readonly string[] => entries.map(([, name]) => `nested/${name}`);
  assert.equal(written.length, 192);
  assert.deepEqual(paths('isDirectory'), ['nested', ...inNested(directories)]);
  assert.deepEqual(paths('isFile'), ['.git', 'keep.txt', ...inNested(files)]);
  assert.equal(readFileSync(join(dest, 'keep.txt'), 'utf8'), 'keep\n');
  assert.equal(readFileSync(join(dest, 'nested', 'f000'), 'utf8'), 'shared\n');
  assert.equal(readFileSync(join(dest, 'nested', 'f062'), 'utf8'), 'last\n');

  const admin = join(repo, '.git', 'worktrees', 'linked');
  assert.equal(readFileSync(join(admin, 'HEAD'), 'utf8'), 'ref: refs/heads/topic\n');
  assert.equal(readFileSync(branchFile('topic'), 'utf8'), `${maximum}\n`);
  const index = readFileSync(join(admin, 'index'));
  assert.equal(index.toString('latin1', 0, 4), 'DIRC');
  assert.equal(index.readUInt32BE(8), 64);
}
