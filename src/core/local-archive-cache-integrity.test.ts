import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import type { PackRegistration } from '../types.js';
import { ensureDir, resolveCacheRoot } from './cache.js';
import { tryExecGitSyncInProcess } from './git.js';
import { bundlePolicyPack, resolvePackSource, resolvePackSourceReadOnly } from './pack-sources.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

const manifest = { version: 1, id: 'archive-pack', name: 'Archive Pack', scope: 'project', formalDir: 'formal' } as const;
const unavailable = /Cached snapshot unavailable for archive pack/;

let cachedBundleTemplate: { readonly bytes: Buffer; readonly sha256: string } | undefined;

async function fixture(t: test.TestContext, fixtureOpts?: { readonly needPackDir?: boolean }) {
  const base = join(resolveCacheRoot(), 'test');
  await ensureDir(base);
  const root = await mkdtemp(join(base, 'archive-integrity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pack = join(root, 'pack');
  if (fixtureOpts?.needPackDir === true || cachedBundleTemplate === undefined) {
    await mkdir(join(pack, 'formal'), { recursive: true });
    await writeFile(join(pack, 'formal', 'retry.qnt'), 'module Retry {}\n');
    await writeFile(join(pack, 'formal', 'manifest.json'), JSON.stringify([{ id: 'retry', file: 'retry.qnt' }]));
    await writeFile(join(pack, 'svega-pack.json'), JSON.stringify(manifest));
  }
  const worktreeRoot = join(root, 'repo');
  await mkdir(worktreeRoot);
  const source = join(root, 'bundle.tgz');
  let sha256: string;
  if (cachedBundleTemplate === undefined) {
    const bundled = await bundlePolicyPack(pack, source);
    sha256 = bundled.sha256;
    cachedBundleTemplate = { bytes: await readFile(source), sha256 };
  } else {
    await writeFile(source, cachedBundleTemplate.bytes, { mode: 0o600 });
    sha256 = cachedBundleTemplate.sha256;
  }
  const cachePacksDir = join(root, 'cache', 'packs');
  const options = { worktreeRoot, cachePacksDir };
  const registration: PackRegistration = { id: 'saved', source, sha256, addedAt: '2026-12-14T00:00:00Z' };
  const mapping = join(cachePacksDir, 'archive-trees', sha256 + '.json');
  const sync = () => resolvePackSource({ ...registration, id: 'preview' }, options);
  const lookup = (overrides: Partial<PackRegistration> = {}) =>
    resolvePackSourceReadOnly({ ...registration, ...overrides }, options);
  return { root, pack, source, sha256, cachePacksDir, registration, mapping, sync, lookup };
}

function entry(content: string): Record<string, unknown> {
  const value: unknown = JSON.parse(content);
  assert.ok(typeof value === 'object' && value !== null);
  return { ...value };
}

async function inventory(dir: string): Promise<string[]> {
  const names = (await readdir(dir, { recursive: true })).sort();
  return Promise.all(names.map(async (name) => {
    const path = join(dir, name);
    const stat = await lstat(path);
    return JSON.stringify([name, stat.ino, stat.mtimeMs, stat.mode, stat.isFile() ? await readFile(path, 'base64') : '']);
  }));
}

test('a pair that mixes two intact trees is rejected', async (t) => {
  const { root, pack, cachePacksDir, registration, mapping, sync, lookup } = await fixture(t, { needPackDir: true });
  const fresh = await sync();
  await writeFile(join(pack, 'svega-pack.json'), JSON.stringify({ ...manifest, name: 'Second Pack' }));
  const source = join(root, 'second.tgz');
  const { sha256 } = await bundlePolicyPack(pack, source);
  const second = await resolvePackSource({ ...registration, source, sha256 }, { cachePacksDir });
  assert.notEqual(second.packDir, fresh.packDir);
  const recorded = await readFile(mapping, 'utf8');
  const other = await readFile(join(cachePacksDir, 'archive-trees', sha256 + '.json'), 'utf8');
  await writeFile(mapping, JSON.stringify({ ...entry(recorded), treeSha256: entry(other).treeSha256 }));
  await assert.rejects(lookup(), unavailable);
  await writeFile(mapping, recorded);
  assert.equal((await lookup()).packDir, fresh.packDir);
});

test('a missing, malformed or incoherent pair checksum is rejected and never repaired by a read', async (t) => {
  const { cachePacksDir, mapping, sync, lookup } = await fixture(t);
  const fresh = await sync();
  const recorded = await readFile(mapping, 'utf8');
  const { checksum, ...unchecked } = entry(recorded);
  assert.ok(typeof checksum === 'string' && /^[a-f0-9]{64}$/.test(checksum));
  for (const corrupted of [unchecked, ...[null, 1, '', '0'.repeat(64), checksum.toUpperCase(), [checksum]]
    .map((value) => ({ ...unchecked, checksum: value }))]) {
    await writeFile(mapping, JSON.stringify(corrupted));
    const before = await inventory(cachePacksDir);
    await assert.rejects(lookup(), unavailable, JSON.stringify(corrupted));
    assert.deepEqual(await inventory(cachePacksDir), before);
  }
  await sync();
  assert.equal(await readFile(mapping, 'utf8'), recorded);
  assert.equal((await lookup()).packDir, fresh.packDir);
});

test('redirected cache entries are rejected until a writable resolution restores real ones', { skip: process.platform === 'win32' }, async (t) => {
  const { root, cachePacksDir, mapping, sync, lookup } = await fixture(t);
  const { packDir } = await sync();
  const outside = join(root, 'outside');
  for (const path of [mapping, join(cachePacksDir, 'archive-trees'), join(cachePacksDir, 'snapshots'), packDir]) {
    await rename(path, outside);
    await symlink(outside, path);
    await assert.rejects(lookup(), unavailable, path);
    await rm(path);
    await rename(outside, path);
    assert.equal((await lookup()).packDir, packDir);
  }

  await rename(mapping, outside);
  await symlink(outside, mapping);
  await sync();
  assert.equal((await lstat(mapping)).isFile(), true);
  assert.equal((await lookup()).packDir, packDir);

  await rm(join(cachePacksDir, 'archive-trees'), { recursive: true });
  await mkdir(join(root, 'foreign'));
  await symlink(join(root, 'foreign'), join(cachePacksDir, 'archive-trees'));
  await assert.rejects(sync(), /real directory/);
  assert.deepEqual(await readdir(join(root, 'foreign')), []);
});

test('writable resolution refuses a redirected snapshots parent before publishing anything', async (t) => {
  const { pack, cachePacksDir, registration, sync, lookup } = await fixture(t, { needPackDir: true });
  const worktreeRoot = join(cachePacksDir, '..', '..', 'repo');
  await writeFile(join(worktreeRoot, 'tracked.txt'), 'keep\n');
  assert.notEqual(tryExecGitSyncInProcess(worktreeRoot, ['init', '-q', '-b', 'main'], isolatedGitEnv), undefined);
  assert.notEqual(tryExecGitSyncInProcess(worktreeRoot, ['add', 'tracked.txt'], isolatedGitEnv), undefined);
  await mkdir(cachePacksDir, { recursive: true });
  await symlink(worktreeRoot, join(cachePacksDir, 'snapshots'));
  const before = await inventory(worktreeRoot);

  await assert.rejects(sync(), /real directory/);
  const directory = { id: 'directory', source: pack, addedAt: registration.addedAt };
  await assert.rejects(resolvePackSource(directory, { worktreeRoot, cachePacksDir }), /real directory/);

  assert.deepEqual(await inventory(worktreeRoot), before);
  assert.deepEqual(await readdir(cachePacksDir), ['snapshots']);
  await assert.rejects(lookup(), unavailable);
});
