import assert from 'node:assert/strict';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { ensureDir, resolveCacheRoot } from './cache.js';
import { bundlePolicyPack, computeFileSha256, resolvePackSource, resolvePackSourceReadOnly } from './pack-sources.js';

const addedAt = '2026-12-16T00:00:00Z';
const unavailable = /Cached snapshot unavailable for archive pack/;

async function makeArchive(root: string, id: string, fields: Readonly<Record<string, unknown>> = {}) {
  const packDir = join(root, id + '-pack');
  await mkdir(packDir, { recursive: true });
  await writeFile(join(packDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id,
    name: id,
    scope: 'project',
    ...fields,
  }));
  const archive = join(root, id + '.tgz');
  const bundled = await bundlePolicyPack(packDir, archive);
  return { ...bundled, archive, packDir, bytes: await readFile(archive) };
}

async function remoteFixture(t: test.TestContext) {
  const base = join(resolveCacheRoot(), 'test');
  await ensureDir(base);
  const root = await mkdtemp(join(base, 'remote-snapshot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundled = await makeArchive(root, 'archive-pack');
  const cachePacksDir = join(root, 'cache', 'packs');
  const source = 'https://packs.example.org/archive-download';
  const ttlSeconds = 60;
  const startedAtMs = Date.parse('2026-12-16T00:00:00Z');
  const registration = { id: 'archive-pack', source, sha256: bundled.sha256, addedAt };
  const options = { cachePacksDir, ttlSeconds, nowMs: startedAtMs };
  const mapping = join(cachePacksDir, 'archive-trees', bundled.sha256 + '.json');
  return { ...bundled, root, cachePacksDir, source, ttlSeconds, startedAtMs, registration, options, mapping };
}

function mockFetch(t: test.TestContext, bodies: Record<string, string | Buffer>): string[] {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    const body = bodies[url];
    if (body === undefined) return new Response('not found', { status: 404 });
    if (typeof body === 'string') return new Response(body, { status: 200 });
    const copy = new Uint8Array(new ArrayBuffer(body.byteLength));
    copy.set(body);
    return new Response(copy, { status: 200 });
  });
  return calls;
}

async function writeNeutralCopy(root: string, archive: string): Promise<string> {
  const siblingDir = join(root, 'sibling');
  const neutralDir = join(root, 'mirror 空間');
  await mkdir(siblingDir);
  await mkdir(neutralDir);
  await writeFile(join(siblingDir, 'archive.data'), 'different bytes with the same filename');
  const neutral = join(neutralDir, 'archive.data');
  await cp(archive, neutral);
  return neutral;
}

async function inventory(dir: string): Promise<string[]> {
  const names = (await readdir(dir, { recursive: true })).sort();
  return Promise.all(names.map(async (name) => {
    const path = join(dir, name);
    const stat = await lstat(path);
    return JSON.stringify([name, stat.ino, stat.mtimeMs, stat.mode, stat.isFile() ? await readFile(path, 'base64') : '']);
  }));
}

test('a verified remote archive seeds local read-only lookup of identical bytes without writes', async (t) => {
  const fixture = await remoteFixture(t);
  const calls = mockFetch(t, { [fixture.source]: fixture.bytes });
  const neutral = await writeNeutralCopy(fixture.root, fixture.archive);
  const localRegistration = { ...fixture.registration, source: neutral };
  const readOnlyOptions = { cachePacksDir: fixture.cachePacksDir };

  await assert.rejects(resolvePackSourceReadOnly(localRegistration, readOnlyOptions), unavailable);
  await assert.rejects(lstat(fixture.cachePacksDir), { code: 'ENOENT' });

  const seeded = await resolvePackSource(fixture.registration, fixture.options);
  assert.equal(calls.length, 1);
  assert.equal(seeded.sha256, fixture.sha256);
  assert.equal(seeded.fromCache, false);
  assert.equal((await lstat(fixture.mapping)).isFile(), true);

  const before = await inventory(fixture.cachePacksDir);
  const resolved = await resolvePackSourceReadOnly(localRegistration, readOnlyOptions);
  assert.equal(resolved.packDir, seeded.packDir);
  assert.equal(resolved.sha256, fixture.sha256);
  assert.deepEqual(resolved.manifest, seeded.manifest);
  assert.deepEqual(await inventory(fixture.cachePacksDir), before);
});

test('offline and TTL cache reuse independently restore a missing archive association without fetching', async (t) => {
  const fixture = await remoteFixture(t);
  const calls = mockFetch(t, { [fixture.source]: fixture.bytes });
  const neutral = await writeNeutralCopy(fixture.root, fixture.archive);
  const lookup = () => resolvePackSourceReadOnly(
    { ...fixture.registration, source: neutral },
    { cachePacksDir: fixture.cachePacksDir },
  );
  const seeded = await resolvePackSource(fixture.registration, fixture.options);
  assert.equal(calls.length, 1);

  await rm(fixture.mapping);
  await assert.rejects(lookup(), unavailable);
  const offline = await resolvePackSource(fixture.registration, {
    ...fixture.options,
    offline: true,
    nowMs: fixture.startedAtMs + 30_000,
  });
  assert.equal(calls.length, 1);
  assert.equal(offline.fromCache, true);
  assert.equal((await lookup()).packDir, seeded.packDir);

  await rm(fixture.mapping);
  await assert.rejects(lookup(), unavailable);
  const fresh = await resolvePackSource(fixture.registration, {
    ...fixture.options,
    nowMs: fixture.startedAtMs + fixture.ttlSeconds * 1000,
  });
  assert.equal(calls.length, 1);
  assert.equal(fresh.fromCache, true);
  assert.equal((await lookup()).packDir, seeded.packDir);
});

test('plain JSON artifacts and directories never create archive associations', async (t) => {
  const fixture = await remoteFixture(t);
  const json = JSON.stringify({ version: 1, id: 'plain-remote', name: 'Plain Remote', scope: 'project' });
  const jsonSource = 'https://packs.example.org/manifest.json';
  mockFetch(t, { [jsonSource]: json });
  const jsonPath = join(fixture.root, 'plain.json');
  await writeFile(jsonPath, json);
  const jsonSha256 = await computeFileSha256(jsonPath);
  const plain = await resolvePackSource(
    { id: 'plain-remote', source: jsonSource, sha256: jsonSha256, addedAt },
    fixture.options,
  );
  assert.equal(plain.sha256, jsonSha256);
  assert.equal(plain.manifest.id, 'plain-remote');
  await assert.rejects(lstat(join(fixture.cachePacksDir, 'archive-trees')), { code: 'ENOENT' });

  const directory = await resolvePackSource(
    { id: 'archive-pack', source: fixture.packDir, addedAt },
    { cachePacksDir: fixture.cachePacksDir },
  );
  assert.equal(directory.manifest.id, 'archive-pack');
  await assert.rejects(lstat(join(fixture.cachePacksDir, 'archive-trees')), { code: 'ENOENT' });

  const remoteDirectory = await resolvePackSource(
    { id: 'remote-directory', source: 'fixture:directory', addedAt },
    {
      ...fixture.options,
      customResolvers: [{ scheme: 'fixture', command: ['fixture', '${dest}'] }],
      executor: async (_command, [dest]) => {
        assert.ok(dest);
        await writeFile(join(dest, 'svega-pack.json'), JSON.stringify({
          version: 1,
          id: 'remote-directory',
          name: 'Remote Directory',
          scope: 'project',
        }));
      },
    },
  );
  assert.equal(remoteDirectory.manifest.id, 'remote-directory');
  await assert.rejects(lstat(join(fixture.cachePacksDir, 'archive-trees')), { code: 'ENOENT' });
});

test('pin and manifest validation failures create no archive association or fresh source index', async (t) => {
  const fixture = await remoteFixture(t);
  const bad = await makeArchive(fixture.root, 'bad-formal', { formalDir: 'missing' });
  const badSource = 'https://packs.example.org/bad-formal.tgz';
  const calls = mockFetch(t, { [fixture.source]: fixture.bytes, [badSource]: bad.bytes });

  await assert.rejects(
    resolvePackSource({ ...fixture.registration, sha256: '0'.repeat(64) }, fixture.options),
    /SHA-256 mismatch/,
  );
  assert.equal(calls.length, 1);
  await assert.rejects(lstat(join(fixture.cachePacksDir, 'archive-trees')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(fixture.cachePacksDir, 'sources')), { code: 'ENOENT' });

  await assert.rejects(
    resolvePackSource({ id: 'bad-formal', source: badSource, sha256: bad.sha256, addedAt }, fixture.options),
    /formalDir/,
  );
  assert.equal(calls.length, 2);
  await assert.rejects(lstat(join(fixture.cachePacksDir, 'archive-trees')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(fixture.cachePacksDir, 'sources')), { code: 'ENOENT' });
});

test('archive association precedes fresh source index publication', async (t) => {
  const fixture = await remoteFixture(t);
  const calls = mockFetch(t, { [fixture.source]: fixture.bytes });
  await mkdir(fixture.cachePacksDir, { recursive: true });
  await writeFile(join(fixture.cachePacksDir, 'archive-trees'), 'occupied');

  await assert.rejects(resolvePackSource(fixture.registration, fixture.options));
  assert.equal(calls.length, 1);
  await assert.rejects(lstat(join(fixture.cachePacksDir, 'artifacts')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(fixture.cachePacksDir, 'sources')), { code: 'ENOENT' });
});
