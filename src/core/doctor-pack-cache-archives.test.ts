import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { ensureDir, resolveCacheRoot } from './cache.js';
import { runDoctor } from './doctor.js';
import { tryExecGitSyncInProcess } from './git.js';
import { bundlePolicyPack } from './pack-sources.js';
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
  const directory = await mkdtemp(join(root, 'svega-doctor-pack-archives-'));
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
