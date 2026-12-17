import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { PackRegistration } from '../types.js';
import { ensureDir, resolveCacheRoot } from './cache.js';
import { runDoctor } from './doctor.js';
import { execGit } from './git.js';
import { bundlePolicyPack, computeDirectorySha256, resolvePackSource } from './pack-sources.js';

const manifest = { version: 1, id: 'fixture', name: 'Fixture', scope: 'project' } as const;

async function makeFixture(): Promise<{ readonly directory: string; readonly repo: string; readonly home: string; readonly cache: string }> {
  const root = join(resolveCacheRoot(), 'test');
  await ensureDir(root);
  const directory = await mkdtemp(join(root, 'svega-doctor-pack-cache-'));
  const repo = join(directory, 'repo');
  const home = join(directory, 'home');
  const cache = join(directory, 'cache');
  await Promise.all([mkdir(repo), mkdir(home)]);
  await execGit(repo, ['init']);
  await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'fixture-repo' }));
  return { directory, repo, home, cache };
}

async function runPacksCheck(fixture: Awaited<ReturnType<typeof makeFixture>>) {
  const report = await runDoctor({
    cwd: fixture.repo,
    homeDir: fixture.home,
    currentVersion: '0.0.0',
    env: { PATH: process.env.PATH, HOME: fixture.home, SVEGA_CACHE_DIR: fixture.cache },
  });
  return report.checks.find((check) => check.id === 'packs');
}

async function writeRegistry(home: string, registrations: readonly object[]): Promise<void> {
  const configDir = join(home, '.config', 'svega');
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, 'packs.json'), JSON.stringify({ version: 1, packs: registrations }));
}

async function assertMissing(path: string): Promise<void> {
  await assert.rejects(access(path));
}

test('doctor validates pinned local JSON and directory packs without changing them or creating cache state', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const jsonPackPath = join(fixture.directory, 'fixture.json');
  const jsonBytes = `${JSON.stringify(manifest)}\n`;
  await writeFile(jsonPackPath, jsonBytes);
  const directoryPackPath = join(fixture.directory, 'directory-pack');
  await mkdir(directoryPackPath);
  await writeFile(join(directoryPackPath, 'svega-pack.json'), JSON.stringify({ ...manifest, id: 'directory-pack' }));
  const jsonSha = createHash('sha256').update(jsonBytes).digest('hex');
  const directorySha = await computeDirectorySha256(directoryPackPath);
  await writeRegistry(fixture.home, [
    { id: 'fixture', source: jsonPackPath, sha256: jsonSha, addedAt: '2026-12-16' },
    { id: 'directory-pack', source: directoryPackPath, sha256: directorySha, addedAt: '2026-12-16' },
  ]);

  const check = await runPacksCheck(fixture);

  assert.equal(check?.status, 'ok');
  assert.match(check?.message ?? '', /2 of 2 registered policy packs valid/);
  assert.deepEqual(await readFile(jsonPackPath, 'utf8'), jsonBytes);
  assert.deepEqual(await readFile(join(directoryPackPath, 'svega-pack.json'), 'utf8'), JSON.stringify({ ...manifest, id: 'directory-pack' }));
  await assertMissing(fixture.cache);
});

test('doctor reports a bad local pin without creating cache state', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const jsonPackPath = join(fixture.directory, 'fixture.json');
  const jsonBytes = `${JSON.stringify(manifest)}\n`;
  await writeFile(jsonPackPath, jsonBytes);
  await writeRegistry(fixture.home, [
    { id: 'fixture', source: jsonPackPath, sha256: '0'.repeat(64), addedAt: '2026-12-16' },
  ]);

  const check = await runPacksCheck(fixture);

  assert.equal(check?.status, 'error');
  assert.match(check?.message ?? '', /SHA-256 mismatch/);
  assert.deepEqual(await readFile(jsonPackPath, 'utf8'), jsonBytes);
  await assertMissing(fixture.cache);
});

test('doctor validates extensionless pinned JSON without changing the source or creating cache state', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const sourcePath = join(fixture.directory, 'extensionless-pack');
  const sourceBytes = `${JSON.stringify(manifest)}\n`;
  await writeFile(sourcePath, sourceBytes);
  const sha256 = createHash('sha256').update(sourceBytes).digest('hex');

  await writeRegistry(fixture.home, [
    { id: 'fixture', source: sourcePath, sha256, addedAt: '2026-12-16' },
  ]);
  const validCheck = await runPacksCheck(fixture);

  assert.equal(validCheck?.status, 'ok');
  assert.match(validCheck?.message ?? '', /1 of 1 registered policy packs valid/);
  assert.deepEqual(await readFile(sourcePath, 'utf8'), sourceBytes);
  await assertMissing(fixture.cache);

  await writeRegistry(fixture.home, [
    { id: 'fixture', source: sourcePath, sha256: '0'.repeat(64), addedAt: '2026-12-16' },
  ]);
  const invalidCheck = await runPacksCheck(fixture);

  assert.equal(invalidCheck?.status, 'error');
  assert.match(invalidCheck?.message ?? '', /SHA-256 mismatch/);
  assert.deepEqual(await readFile(sourcePath, 'utf8'), sourceBytes);
  await assertMissing(fixture.cache);
});

test('doctor enforces the minimum Vega version for a valid local pack', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const packManifest = { ...manifest, minVegaVersion: '1.0.0' };
  const jsonPackPath = join(fixture.directory, 'fixture.json');
  const jsonBytes = `${JSON.stringify(packManifest)}\n`;
  await writeFile(jsonPackPath, jsonBytes);
  const sha256 = createHash('sha256').update(jsonBytes).digest('hex');
  await writeRegistry(fixture.home, [
    { id: 'fixture', source: jsonPackPath, sha256, addedAt: '2026-12-16' },
  ]);

  const check = await runPacksCheck(fixture);

  assert.equal(check?.status, 'error');
  assert.match(check?.message ?? '', /requires svega >= 1\.0\.0 \(running 0\.0\.0\)/);
  assert.deepEqual(await readFile(jsonPackPath, 'utf8'), jsonBytes);
  await assertMissing(fixture.cache);
});

test('doctor leaves unavailable remote packs unverified and the cache absent', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  await writeRegistry(fixture.home, [
    { id: 'remote', source: 'git+https://example.invalid/policy.git#ref=main', sha256: '0'.repeat(64), addedAt: '2026-12-16' },
  ]);

  const check = await runPacksCheck(fixture);

  assert.equal(check?.status, 'error');
  assert.match(check?.message ?? '', /not available in offline read-only cache/);
  await assertMissing(fixture.cache);
});

test('doctor verifies a local archive pin before reporting an unavailable snapshot', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const sourceDir = join(fixture.directory, 'archive-source');
  await mkdir(sourceDir);
  await writeFile(join(sourceDir, 'svega-pack.json'), JSON.stringify({ ...manifest, id: 'archive' }));
  const archivePath = join(fixture.directory, 'fixture.tgz');
  const { sha256 } = await bundlePolicyPack(sourceDir, archivePath);
  await writeRegistry(fixture.home, [
    { id: 'archive', source: archivePath, sha256, addedAt: '2026-12-16' },
  ]);

  const check = await runPacksCheck(fixture);

  assert.equal(check?.status, 'error');
  assert.match(check?.message ?? '', /Cached snapshot unavailable for archive pack archive/);
  await assertMissing(fixture.cache);
});

test('doctor rejects a local archive with a wrong pin before reporting an unavailable snapshot', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const sourceDir = join(fixture.directory, 'archive-source');
  await mkdir(sourceDir);
  await writeFile(join(sourceDir, 'svega-pack.json'), JSON.stringify({ ...manifest, id: 'archive' }));
  const archivePath = join(fixture.directory, 'fixture.tgz');
  await bundlePolicyPack(sourceDir, archivePath);
  await writeRegistry(fixture.home, [
    { id: 'archive', source: archivePath, sha256: '0'.repeat(64), addedAt: '2026-12-16' },
  ]);

  const check = await runPacksCheck(fixture);

  assert.equal(check?.status, 'error');
  assert.match(check?.message ?? '', /SHA-256 mismatch/);
  assert.doesNotMatch(check?.message ?? '', /Cached snapshot unavailable/);
  await assertMissing(fixture.cache);
});

async function inventory(directory: string): Promise<string[]> {
  const names = (await readdir(directory, { recursive: true })).sort();
  return Promise.all(names.map(async (name) => {
    const path = join(directory, name);
    const stat = await lstat(path);
    return JSON.stringify([name, stat.ino, stat.mtimeMs, stat.mode, stat.isFile() ? await readFile(path, 'base64') : '']);
  }));
}

async function assertDoctorVerifiesCachedHttpsPin(
  t: test.TestContext,
  fixture: Awaited<ReturnType<typeof makeFixture>>,
  id: string,
  bytes: Buffer,
): Promise<void> {
  const source = `https://packs.example.invalid/${id}`;
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const registration: PackRegistration = { id, source, sha256, addedAt: '2026-12-16' };
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(Uint8Array.from(bytes), { status: 200 });
  });
  await resolvePackSource(registration, { cachePacksDir: join(fixture.cache, 'packs'), worktreeRoot: fixture.repo });
  assert.deepEqual(calls, [source]);

  await writeRegistry(fixture.home, [registration]);
  const beforeValid = await inventory(fixture.directory);
  const validCheck = await runPacksCheck(fixture);

  assert.equal(validCheck?.status, 'ok');
  assert.match(validCheck?.message ?? '', /1 of 1 registered policy packs valid/);
  assert.deepEqual(await inventory(fixture.directory), beforeValid);
  assert.deepEqual(calls, [source]);

  const wrongSha256 = '0'.repeat(64);
  await writeRegistry(fixture.home, [{ ...registration, sha256: wrongSha256 }]);
  const beforeInvalid = await inventory(fixture.directory);
  const invalidCheck = await runPacksCheck(fixture);

  assert.equal(invalidCheck?.status, 'error');
  assert.match(invalidCheck?.message ?? '', new RegExp(`SHA-256 mismatch for pack ${id}: expected ${wrongSha256}, got ${sha256}`));
  assert.doesNotMatch(invalidCheck?.message ?? '', /offline read-only cache|Cached snapshot unavailable/);
  assert.deepEqual(await inventory(fixture.directory), beforeInvalid);
  assert.deepEqual(calls, [source]);
}

test('doctor verifies the pin of a cached HTTPS JSON pack without writes or fetches', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));

  await assertDoctorVerifiesCachedHttpsPin(t, fixture, 'remote-json', Buffer.from(JSON.stringify({ ...manifest, id: 'remote-json' })));
});

test('doctor verifies the pin of a cached HTTPS archive pack without writes or fetches', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const sourceDir = join(fixture.directory, 'archive-source');
  await mkdir(sourceDir);
  await writeFile(join(sourceDir, 'svega-pack.json'), JSON.stringify({ ...manifest, id: 'remote-archive' }));
  const archivePath = join(fixture.directory, 'fixture.tgz');
  await bundlePolicyPack(sourceDir, archivePath);

  await assertDoctorVerifiesCachedHttpsPin(t, fixture, 'remote-archive', await readFile(archivePath));
});
