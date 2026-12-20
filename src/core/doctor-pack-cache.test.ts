import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { ensureDir, resolveCacheRoot } from './cache.js';
import { runDoctor } from './doctor.js';
import { tryExecGitSyncInProcess } from './git.js';
import { computeDirectorySha256 } from './pack-sources.js';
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
  const directory = await mkdtemp(join(root, 'svega-doctor-pack-cache-'));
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
