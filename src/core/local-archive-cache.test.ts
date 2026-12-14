import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { PackRegistration } from '../types.js';
import { ensureDir, resolveCacheRoot } from './cache.js';
import { bundlePolicyPack, resolvePackSource, resolvePackSourceReadOnly } from './pack-sources.js';

const manifest = { version: 1, id: 'archive-pack', name: 'Archive Pack', scope: 'project', formalDir: 'formal' } as const;
const unavailable = /Cached snapshot unavailable for archive pack/;

async function fixture(t: test.TestContext) {
  const base = join(resolveCacheRoot(), 'test');
  await ensureDir(base);
  const root = await mkdtemp(join(base, 'archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pack = join(root, 'pack');
  await mkdir(join(pack, 'formal'), { recursive: true });
  await writeFile(join(pack, 'formal', 'retry.qnt'), 'module Retry {}\n');
  await writeFile(join(pack, 'formal', 'manifest.json'), JSON.stringify([{ id: 'retry', file: 'retry.qnt' }]));
  await writeFile(join(pack, 'svega-pack.json'), JSON.stringify(manifest));
  const worktreeRoot = join(root, 'repo');
  await mkdir(worktreeRoot);
  const source = join(root, 'bundle.tgz');
  const { sha256 } = await bundlePolicyPack(pack, source);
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

test('read-only lookup of an unsynced archive fails without creating the cache', async (t) => {
  const { cachePacksDir, lookup } = await fixture(t);
  await assert.rejects(lookup(), unavailable);
  await assert.rejects(lstat(cachePacksDir), { code: 'ENOENT' });
});

test('a synced archive reopens its verified tree under another id and location without writing', async (t) => {
  const { root, source, sha256, cachePacksDir, sync, lookup } = await fixture(t);
  const fresh = await sync();
  const moved = join(root, 'elsewhere.bundle');
  await rename(source, moved);
  const before = await inventory(cachePacksDir);
  const expected = { packDir: fresh.packDir, manifest: fresh.manifest, sha256, cached: true };
  assert.deepEqual(await lookup({ source: moved }), expected);
  assert.deepEqual(await lookup({ source: 'file:' + moved, id: 'renamed' }), expected);
  assert.deepEqual(await inventory(cachePacksDir), before);
});

test('a gzip archive with a .json name reopens like any other archive', async (t) => {
  const { root, source, sha256, sync, lookup } = await fixture(t);
  const misnamed = join(root, 'bundle.json');
  await cp(source, misnamed);
  const fresh = await sync();
  assert.equal((await lookup({ source: misnamed })).packDir, fresh.packDir);
  assert.equal((await lookup({ source: misnamed })).sha256, sha256);
});

test('standalone JSON never records an archive association', async (t) => {
  const { root, cachePacksDir } = await fixture(t);
  const source = join(root, 'manifest.json');
  await writeFile(source, JSON.stringify({ version: 1, id: 'plain', name: 'Plain', scope: 'project' }));
  const options = { cachePacksDir };
  const registration = { id: 'plain', source, addedAt: '2026-12-14T00:00:00Z' };
  await resolvePackSource(registration, options);
  assert.equal((await resolvePackSourceReadOnly(registration, options)).packDir, root);
  await assert.rejects(lstat(join(cachePacksDir, 'archive-trees')), { code: 'ENOENT' });
});

test('pin mismatch and changed archive bytes are rejected', async (t) => {
  const { source, sync, lookup } = await fixture(t);
  await sync();
  await assert.rejects(lookup({ sha256: '0'.repeat(64) }), /SHA-256 mismatch/);
  await appendFile(source, 'changed');
  await assert.rejects(lookup(), /SHA-256 mismatch/);
});

test('missing or malformed associations are rejected without falling back to a digest-named directory', async (t) => {
  const { sha256, cachePacksDir, mapping, sync, lookup } = await fixture(t);
  const fresh = await sync();
  const recorded = entry(await readFile(mapping, 'utf8'));
  await cp(fresh.packDir, join(cachePacksDir, 'snapshots', sha256), { recursive: true });
  const malformed = [
    '{', 'null', '[]',
    JSON.stringify({ ...recorded, version: 2 }),
    JSON.stringify({ ...recorded, sha256: '0'.repeat(64) }),
    JSON.stringify({ ...recorded, treeSha256: '../snapshots/' + sha256 }),
    JSON.stringify({ ...recorded, treeSha256: '0'.repeat(64) }),
  ];
  for (const content of malformed) {
    await writeFile(mapping, content);
    await assert.rejects(lookup(), unavailable, content);
  }
  await rm(mapping);
  await assert.rejects(lookup(), unavailable);
  await sync();
  assert.equal((await lookup()).packDir, fresh.packDir);
});

test('a pair that mixes two intact trees is rejected', async (t) => {
  const { root, pack, cachePacksDir, registration, mapping, sync, lookup } = await fixture(t);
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

test('modified snapshot trees are rejected and never repaired by a read', async (t) => {
  const { cachePacksDir, sync, lookup } = await fixture(t);
  const fresh = await sync();
  await appendFile(join(fresh.packDir, 'formal', 'retry.qnt'), '// changed\n');
  const before = await inventory(cachePacksDir);
  await assert.rejects(lookup(), unavailable);
  assert.deepEqual(await inventory(cachePacksDir), before);
  await rm(fresh.packDir, { recursive: true });
  await assert.rejects(lookup(), unavailable);
  await sync();
  assert.equal((await lookup()).packDir, fresh.packDir);
});

test('redirected cache entries are rejected until a writable resolution restores real ones', async (t) => {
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
  const { pack, cachePacksDir, registration, sync, lookup } = await fixture(t);
  const worktreeRoot = join(cachePacksDir, '..', '..', 'repo');
  await writeFile(join(worktreeRoot, 'tracked.txt'), 'keep\n');
  execFileSync('git', ['init', '--quiet'], { cwd: worktreeRoot });
  execFileSync('git', ['add', 'tracked.txt'], { cwd: worktreeRoot });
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
