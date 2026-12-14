import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { canonicalPath } from './verify.js';

async function tempRoot(t: TestContext): Promise<string> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(await realpath(cacheRoot), 'evidence-directory-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function snapshot(root: string): Promise<string[]> {
  const names = (await readdir(root, { recursive: true })).sort();
  return Promise.all(names.map(async (name) => {
    const path = join(root, name);
    const info = await lstat(path);
    const content = info.isSymbolicLink() ? await readlink(path) : info.isFile() ? await readFile(path, 'utf8') : '';
    return [name, info.mode, info.mtimeMs, content].join('|');
  }));
}

test('an existing absolute path resolves to its real path', async (t) => {
  const root = await tempRoot(t);
  const file = join(root, 'report.json');
  await writeFile(file, '{}');
  assert.equal(await canonicalPath(root), root);
  assert.equal(await canonicalPath(file), file);
});

test('multiple nonexistent tail components are kept without creating them', async (t) => {
  const root = await tempRoot(t);
  await writeFile(join(root, 'keep.txt'), 'keep');
  const before = await snapshot(root);
  assert.equal(await canonicalPath(join(root, 'one', 'two', 'three')), join(root, 'one', 'two', 'three'));
  assert.deepEqual(await snapshot(root), before);
});

test('a symlinked existing parent is resolved before missing descendants', async (t) => {
  const root = await tempRoot(t);
  const target = join(root, 'target');
  const link = join(root, 'link');
  await mkdir(target);
  await writeFile(join(target, 'keep.txt'), 'keep');
  await symlink(target, link);
  const before = await snapshot(root);
  assert.equal(await canonicalPath(link), target);
  assert.equal(await canonicalPath(join(link, 'missing', 'deeper')), join(target, 'missing', 'deeper'));
  assert.deepEqual(await snapshot(root), before);
});

test('a path below a file rejects with ENOTDIR', async (t) => {
  const root = await tempRoot(t);
  const file = join(root, 'file');
  await writeFile(file, 'content');
  const before = await snapshot(root);
  await assert.rejects(canonicalPath(join(file, 'child')), { code: 'ENOTDIR' });
  await assert.rejects(canonicalPath(join(file, 'child', 'deeper')), { code: 'ENOTDIR' });
  assert.deepEqual(await snapshot(root), before);
});

test('a symlink loop rejects with ELOOP', async (t) => {
  const root = await tempRoot(t);
  await symlink(join(root, 'second'), join(root, 'first'));
  await symlink(join(root, 'first'), join(root, 'second'));
  const before = await snapshot(root);
  await assert.rejects(canonicalPath(join(root, 'first')), { code: 'ELOOP' });
  await assert.rejects(canonicalPath(join(root, 'first', 'missing')), { code: 'ELOOP' });
  assert.deepEqual(await snapshot(root), before);
});
