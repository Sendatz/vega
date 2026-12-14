import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rename, rm, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { landedPackRegistration, repositoryPackPath } from './cli-landed-pack.js';
import { ensureDir, resolveCacheRoot } from './core/cache.js';
import type { PackRegistration } from './types.js';

async function fixture(t: test.TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const directory = await mkdtemp(join(cacheRoot, 'landed pack-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const parent = await realpath(directory);
  const root = join(parent, 'repo');
  const alias = join(parent, 'repo alias');
  const sibling = join(parent, 'repo-copy');
  await mkdir(root);
  await mkdir(sibling);
  await symlink(root, alias, 'dir');
  return { root, alias, sibling };
}

test('preserves the registered location through a move and an external replacement', async (t) => {
  const { root, alias, sibling } = await fixture(t);
  const path = join('tools', 'local pack');
  const local = join(root, path);
  await mkdir(local, { recursive: true });
  await rename(local, join(root, 'moved'));
  for (const base of [root, alias]) {
    assert.equal(repositoryPackPath(root, base), '');
    assert.equal(repositoryPackPath(root, join(base, path)), path);
  }

  await symlink(sibling, local, 'dir');
  for (const base of [root, alias]) {
    assert.equal(repositoryPackPath(root, join(base, path)), path);
    assert.equal(repositoryPackPath(root, join(base, path, 'missing')), join(path, 'missing'));
  }
});

test('uses the first repository alias even when a nested link points back to the root', async (t) => {
  const { root, alias } = await fixture(t);
  await symlink(root, join(root, 'nested'), 'dir');
  assert.equal(repositoryPackPath(root, join(alias, 'nested', 'pack')), join('nested', 'pack'));
});

test('rewrites only the file source and keeps the pin and registration metadata', async (t) => {
  const { root, alias } = await fixture(t);
  const registration: PackRegistration = {
    id: 'local', source: pathToFileURL(join(alias, 'my pack')).href, scope: 'project',
    sha256: 'f'.repeat(64), headers: { Accept: 'application/json' },
    addedAt: '2026-01-01', lastSyncedAt: '2026-01-02',
  };
  const fallback = async () => assert.fail('Unexpected fallback for a repository pack');
  const mapped = await landedPackRegistration(registration, root, fallback);
  assert.deepEqual(mapped, { ...registration, source: './my pack' });
  const atRoot = await landedPackRegistration({ ...registration, source: root }, root, fallback);
  assert.equal(atRoot.source, './');
});

test('passes outside paths, links to descendants and non-file sources to the fallback once', async (t) => {
  const { root, sibling } = await fixture(t);
  const tools = join(root, 'tools');
  await mkdir(tools);
  const link = join(sibling, 'link');
  await symlink(tools, link, 'dir');
  for (const path of [dirname(root), sibling, join(sibling, 'missing'), link]) {
    assert.equal(repositoryPackPath(root, path), undefined);
  }
  for (const source of [sibling, link, './tools', 'npm:example']) {
    const registration = { id: 'pack', source, addedAt: '' };
    const result = { ...registration, source: 'fallback' };
    let calls = 0;
    const mapped = await landedPackRegistration(registration, root, async (original, base) => {
      calls++;
      assert.equal(original, registration);
      assert.equal(base, root);
      return result;
    });
    assert.equal(mapped, result);
    assert.equal(calls, 1);
  }
});
