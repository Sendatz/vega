import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { PackRegistration } from '../types.js';
import { ensureDir, resolveCacheRoot } from './cache.js';
import { bundlePolicyPack, resolvePackSource, resolvePackSourceReadOnly } from './pack-sources.js';

const addedAt = '2026-12-16T00:00:00Z';

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function jsonBytes(id: string): Buffer {
  return Buffer.from(JSON.stringify({ version: 1, id, name: id, scope: 'project' }));
}

async function fixture(t: test.TestContext) {
  const base = join(resolveCacheRoot(), 'test');
  await ensureDir(base);
  const root = await mkdtemp(join(base, 'remote-read-only-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cachePacksDir = join(root, 'external-cache', 'packs');
  return { root, cachePacksDir };
}

async function makeArchive(root: string, id: string) {
  const packDir = join(root, id + '-pack');
  await mkdir(packDir, { recursive: true });
  await writeFile(join(packDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id,
    name: id,
    scope: 'project',
  }));
  const archive = join(root, 'archive-download');
  const bundled = await bundlePolicyPack(packDir, archive);
  return { ...bundled, bytes: await readFile(archive) };
}

function mockFetch(t: test.TestContext, bodies: Readonly<Record<string, Buffer>>): string[] {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    const body = bodies[url];
    if (body === undefined) return new Response('not found', { status: 404 });
    const copy = new Uint8Array(new ArrayBuffer(body.byteLength));
    copy.set(body);
    return new Response(copy, { status: 200 });
  });
  return calls;
}

async function inventory(dir: string): Promise<string[]> {
  const names = (await readdir(dir, { recursive: true })).sort();
  return Promise.all(names.map(async (name) => {
    const path = join(dir, name);
    const stat = await lstat(path);
    return JSON.stringify([name, stat.ino, stat.mtimeMs, stat.mode, stat.isFile() ? await readFile(path, 'base64') : '']);
  }));
}

async function onlyFile(dir: string): Promise<string> {
  const entries = await readdir(dir);
  assert.equal(entries.length, 1);
  const [name] = entries;
  if (name === undefined) throw new Error('Expected one cache file');
  return join(dir, name);
}

test('cached remote JSON resolves from its verified snapshot without writes or fetches', async (t) => {
  const { cachePacksDir } = await fixture(t);
  const bytes = jsonBytes('remote-json');
  const digest = sha256(bytes);
  const source = 'https://packs.example.org/download-alpha';
  const registration: PackRegistration = { id: 'remote-json', source, sha256: digest, addedAt };
  const calls = mockFetch(t, { [source]: bytes });

  await assert.rejects(resolvePackSourceReadOnly(registration, { cachePacksDir }), /not available/);
  await assert.rejects(lstat(cachePacksDir), { code: 'ENOENT' });

  const seeded = await resolvePackSource(registration, { cachePacksDir });
  assert.equal(seeded.sha256, digest);
  assert.equal(calls.length, 1);

  const before = await inventory(cachePacksDir);
  const resolved = await resolvePackSourceReadOnly(registration, { cachePacksDir });
  assert.equal(resolved.cached, true);
  assert.equal(resolved.sha256, digest);
  assert.equal(resolved.packDir, seeded.packDir);
  assert.equal(dirname(resolved.packDir), join(cachePacksDir, 'snapshots'));
  assert.deepEqual(resolved.manifest, seeded.manifest);
  assert.deepEqual(await inventory(cachePacksDir), before);
  assert.equal(calls.length, 1);

  await assert.rejects(
    resolvePackSourceReadOnly({ ...registration, sha256: '0'.repeat(64) }, { cachePacksDir }),
    /SHA-256 mismatch for pack remote-json/,
  );
  assert.deepEqual(await inventory(cachePacksDir), before);
  assert.equal(calls.length, 1);
});

test('cached remote gzip resolves through its verified snapshot association without writes or fetches', async (t) => {
  const { root, cachePacksDir } = await fixture(t);
  const archive = await makeArchive(root, 'remote-archive');
  const source = 'https://packs.example.org/download-beta';
  const registration: PackRegistration = { id: 'remote-archive', source, sha256: archive.sha256, addedAt };
  const calls = mockFetch(t, { [source]: archive.bytes });

  const seeded = await resolvePackSource(registration, { cachePacksDir });
  assert.equal(seeded.sha256, archive.sha256);
  assert.equal(calls.length, 1);

  const before = await inventory(cachePacksDir);
  const resolved = await resolvePackSourceReadOnly(registration, { cachePacksDir });
  assert.equal(resolved.cached, true);
  assert.equal(resolved.sha256, archive.sha256);
  assert.equal(resolved.packDir, seeded.packDir);
  assert.equal(dirname(resolved.packDir), join(cachePacksDir, 'snapshots'));
  assert.deepEqual(resolved.manifest, seeded.manifest);
  assert.deepEqual(await inventory(cachePacksDir), before);
  assert.equal(calls.length, 1);
});

test('substituted cached artifacts and damaged or missing indexes fail closed without writes or fetches', async (t) => {
  const { cachePacksDir } = await fixture(t);
  const bytes = jsonBytes('remote-json');
  const digest = sha256(bytes);
  const source = 'https://packs.example.org/download-gamma';
  const registration: PackRegistration = { id: 'remote-json', source, addedAt };
  const calls = mockFetch(t, { [source]: bytes });
  const seeded = await resolvePackSource(registration, { cachePacksDir });
  assert.equal(calls.length, 1);

  const indexPath = await onlyFile(join(cachePacksDir, 'sources'));
  const artifactPath = join(cachePacksDir, 'artifacts', digest);
  const originalIndex = await readFile(indexPath, 'utf8');
  const readOnly = () => resolvePackSourceReadOnly(registration, { cachePacksDir });
  const initial = await readOnly();
  assert.equal(initial.sha256, digest);
  assert.equal(initial.packDir, seeded.packDir);

  await writeFile(artifactPath, jsonBytes('substituted-json'));
  const substituted = await inventory(cachePacksDir);
  await assert.rejects(readOnly(), /Cached pack SHA-256 mismatch/);
  assert.deepEqual(await inventory(cachePacksDir), substituted);
  assert.equal(calls.length, 1);

  await writeFile(artifactPath, bytes);
  await writeFile(indexPath, '{');
  const corruptIndex = await inventory(cachePacksDir);
  await assert.rejects(readOnly());
  assert.deepEqual(await inventory(cachePacksDir), corruptIndex);
  assert.equal(calls.length, 1);

  const decodedIndex: unknown = JSON.parse(originalIndex);
  assert.ok(typeof decodedIndex === 'object' && decodedIndex !== null && !Array.isArray(decodedIndex));
  await cp(seeded.packDir, join(cachePacksDir, 'snapshots', digest), { recursive: true });
  await writeFile(indexPath, JSON.stringify({ ...decodedIndex, kind: 'directory' }));
  const wrongKind = await inventory(cachePacksDir);
  await assert.rejects(readOnly(), /Invalid pack cache entry/);
  assert.deepEqual(await inventory(cachePacksDir), wrongKind);
  assert.equal(calls.length, 1);

  await rm(indexPath);
  const missingIndex = await inventory(cachePacksDir);
  await assert.rejects(readOnly(), /not available/);
  assert.deepEqual(await inventory(cachePacksDir), missingIndex);
  assert.equal(calls.length, 1);

  await writeFile(indexPath, originalIndex, { mode: 0o600 });
  await rm(artifactPath);
  const missingArtifact = await inventory(cachePacksDir);
  await assert.rejects(readOnly());
  assert.deepEqual(await inventory(cachePacksDir), missingArtifact);
  assert.equal(calls.length, 1);
});

test('damaged or missing remote JSON snapshots fail closed without repair', async (t) => {
  const { cachePacksDir } = await fixture(t);
  const bytes = jsonBytes('remote-json');
  const source = 'https://packs.example.org/download-delta';
  const registration: PackRegistration = { id: 'remote-json', source, sha256: sha256(bytes), addedAt };
  const calls = mockFetch(t, { [source]: bytes });
  const seeded = await resolvePackSource(registration, { cachePacksDir });
  assert.equal(calls.length, 1);
  const readOnly = () => resolvePackSourceReadOnly(registration, { cachePacksDir });

  await appendFile(join(seeded.packDir, 'svega-pack.json'), '\n');
  const damaged = await inventory(cachePacksDir);
  await assert.rejects(readOnly());
  assert.deepEqual(await inventory(cachePacksDir), damaged);
  assert.equal(calls.length, 1);

  await rm(seeded.packDir, { recursive: true });
  const missing = await inventory(cachePacksDir);
  await assert.rejects(readOnly());
  assert.deepEqual(await inventory(cachePacksDir), missing);
  assert.equal(calls.length, 1);
});

test('damaged or missing archive associations and snapshots fail closed without repair', async (t) => {
  const { root, cachePacksDir } = await fixture(t);
  const archive = await makeArchive(root, 'remote-archive');
  const source = 'https://packs.example.org/download-epsilon';
  const registration: PackRegistration = { id: 'remote-archive', source, sha256: archive.sha256, addedAt };
  const calls = mockFetch(t, { [source]: archive.bytes });
  const seeded = await resolvePackSource(registration, { cachePacksDir });
  assert.equal(calls.length, 1);
  const mapping = join(cachePacksDir, 'archive-trees', archive.sha256 + '.json');
  const recorded = await readFile(mapping, 'utf8');
  const readOnly = () => resolvePackSourceReadOnly(registration, { cachePacksDir });

  const decoded: unknown = JSON.parse(recorded);
  assert.ok(typeof decoded === 'object' && decoded !== null && !Array.isArray(decoded));
  await writeFile(mapping, JSON.stringify({ ...decoded, checksum: '0'.repeat(64) }));
  const corruptAssociation = await inventory(cachePacksDir);
  await assert.rejects(readOnly());
  assert.deepEqual(await inventory(cachePacksDir), corruptAssociation);
  assert.equal(calls.length, 1);

  await rm(mapping);
  const missingAssociation = await inventory(cachePacksDir);
  await assert.rejects(readOnly());
  assert.deepEqual(await inventory(cachePacksDir), missingAssociation);
  assert.equal(calls.length, 1);

  await writeFile(mapping, recorded, { mode: 0o600 });
  await appendFile(join(seeded.packDir, 'svega-pack.json'), '\n');
  const damagedSnapshot = await inventory(cachePacksDir);
  await assert.rejects(readOnly());
  assert.deepEqual(await inventory(cachePacksDir), damagedSnapshot);
  assert.equal(calls.length, 1);

  await rm(seeded.packDir, { recursive: true });
  const missingSnapshot = await inventory(cachePacksDir);
  await assert.rejects(readOnly());
  assert.deepEqual(await inventory(cachePacksDir), missingSnapshot);
  assert.equal(calls.length, 1);
});
