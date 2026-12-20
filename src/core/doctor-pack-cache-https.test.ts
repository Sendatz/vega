import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { PackRegistration } from '../types.js';
import { ensureDir, resolveCacheRoot } from './cache.js';
import { runDoctor } from './doctor.js';
import { tryExecGitSyncInProcess } from './git.js';
import { bundlePolicyPack, resolvePackSource } from './pack-sources.js';
import { withAmbientEnv } from './signing-env.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: '/usr/bin:/bin',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

const manifest = { version: 1, id: 'fixture', name: 'Fixture', scope: 'project' } as const;

async function makeFixture(): Promise<{ readonly directory: string; readonly repo: string; readonly home: string; readonly cache: string }> {
  const root = join(resolveCacheRoot(), 'test');
  await ensureDir(root);
  const directory = await mkdtemp(join(root, 'svega-doctor-pack-https-'));
  const repo = join(directory, 'repo');
  const home = join(directory, 'home');
  const cache = join(directory, 'cache');
  await Promise.all([mkdir(repo), mkdir(home)]);
  assert.notEqual(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main'], isolatedGitEnv), undefined);
  await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'fixture-repo' }));
  return { directory, repo, home, cache };
}

async function runPacksCheck(fixture: Awaited<ReturnType<typeof makeFixture>>) {
  const env: NodeJS.ProcessEnv = { ...isolatedGitEnv, HOME: fixture.home, SVEGA_CACHE_DIR: fixture.cache };
  const report = await withAmbientEnv(env, () => runDoctor({
    cwd: fixture.repo,
    homeDir: fixture.home,
    svegaRoot: fixture.directory,
    currentVersion: '0.0.0',
    env,
  }));
  return report.checks.find((check) => check.id === 'packs');
}

async function writeRegistry(home: string, registrations: readonly object[]): Promise<void> {
  const configDir = join(home, '.config', 'svega');
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, 'packs.json'), JSON.stringify({ version: 1, packs: registrations }));
}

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
