import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from './core/cache.js';

async function replayFixture(t: TestContext, layout: 'standard' | 'separate') {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(resolve(cacheRoot), 'replay location-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const primary = join(root, 'primary');
  const linked = join(root, 'linked');
  const sibling = join(root, 'sibling');
  const common = join(root, 'common');
  const env = {
    PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: root, TMPDIR: root,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
  };
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ], { cwd: root, env, stdio: 'pipe' });
  const storage = layout === 'separate' ? ['--separate-git-dir', common] : [];
  git('init', '-q', '--template=', '-b', 'main', ...storage, primary);
  git('-C', primary, 'commit', '-qm', 'base', '--allow-empty');
  for (const path of [linked, sibling]) git('-C', primary, 'worktree', 'add', '-q', '--detach', path);

  const script = join(linked, 'scripts', 'vega-replay.mjs');
  await mkdir(join(linked, 'scripts'));
  await copyFile(new URL('../scripts/vega-replay.mjs', import.meta.url), script);
  await symlink(new URL('../node_modules', import.meta.url), join(linked, 'node_modules'), 'dir');

  function replay(cache: string) {
    const result = spawnSync(process.execPath, [script], {
      cwd: linked, env: { ...env, SVEGA_CACHE_DIR: cache }, encoding: 'utf8',
    });
    assert.ifError(result.error);
    const report: unknown = JSON.parse(result.stdout);
    return { exitCode: result.status, report };
  }

  async function rejectsCacheInside(directory: string) {
    const cache = join(directory, 'new-cache');
    assert.deepEqual(replay(cache), {
      exitCode: 1,
      report: { schemaVersion: 1, status: 'error', error: 'The cache directory must be outside the repository.' },
    });
    await assert.rejects(lstat(cache), { code: 'ENOENT' });
  }
  return { root, primary, linked, sibling, common, replay, rejectsCacheInside };
}

test('replay rejects caches in every checkout before creating directories', async (t) => {
  const { root, primary, linked, sibling, replay, rejectsCacheInside } = await replayFixture(t, 'standard');
  await t.test('primary checkout', () => rejectsCacheInside(primary));
  await t.test('current linked checkout', () => rejectsCacheInside(linked));
  await t.test('sibling checkout', () => rejectsCacheInside(sibling));
  await t.test('external symlink into a sibling subdirectory', async () => {
    const nested = join(sibling, 'nested');
    const alias = join(root, 'alias');
    await mkdir(nested);
    await symlink(nested, alias, 'dir');
    await rejectsCacheInside(alias);
  });
  await t.test('allows an external cache sharing the checkout name prefix', async () => {
    const cache = linked + '-cache';
    const { exitCode, report } = replay(cache);
    assert.equal(exitCode, 2);
    assert.partialDeepStrictEqual(report, { schemaVersion: 1, status: 'missing' });
    assert.deepEqual(await readdir(join(cache, 'replay')), []);
  });
});

test('replay rejects a cache in the separate common Git directory before creating it', async (t) => {
  const { common, rejectsCacheInside } = await replayFixture(t, 'separate');
  await rejectsCacheInside(common);
});
