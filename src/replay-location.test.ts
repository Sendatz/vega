import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from './core/cache.js';

async function replayFixture(t: TestContext, layout: 'standard' | 'separate') {
  const cr = resolveCacheRoot();
  await ensureDir(cr);
  const root = await mkdtemp(join(resolve(cr), 'replay location-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [primary, linked, sibling, common] = ['primary', 'linked', 'sibling', 'common'].map((n) => join(root, n)) as [string, string, string, string];
  const env = {
    PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: root, TMPDIR: root,
    NODE_COMPILE_CACHE: join(cr, 'v8-compile-cache'),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
  };
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@e.invalid', ...a], { cwd: root, env, stdio: 'pipe' });
  const storage = layout === 'separate' ? ['--separate-git-dir', common] : [];
  git('init', '-q', '--template=', '-b', 'main', ...storage, primary);
  git('-C', primary, 'commit', '-qm', 'base', '--allow-empty');
  for (const p of [linked, sibling]) git('-C', primary, 'worktree', 'add', '-q', '--detach', p);
  const script = join(linked, 'scripts', 'vega-replay.mjs');
  await mkdir(join(linked, 'scripts'));
  await copyFile(new URL('../scripts/vega-replay.mjs', import.meta.url), script);
  await symlink(new URL('../node_modules', import.meta.url), join(linked, 'node_modules'), 'dir');

  const replay = (c: string) => new Promise<{ exitCode: number; report: unknown }>((res, rej) => {
    execFile(process.execPath, [script], { cwd: linked, env: { ...env, SVEGA_CACHE_DIR: c }, encoding: 'utf8' }, (e, out) => {
      if (e && typeof e.code !== 'number') { rej(e); return; }
      res({ exitCode: e && typeof e.code === 'number' ? e.code : 0, report: JSON.parse(out) as unknown });
    });
  });
  async function rejects(dir: string) {
    const c = join(dir, 'new-cache');
    assert.deepEqual(await replay(c), {
      exitCode: 1,
      report: { schemaVersion: 1, status: 'error', error: 'The cache directory must be outside the repository.' },
    });
    await assert.rejects(lstat(c), { code: 'ENOENT' });
  }
  return { root, primary, linked, sibling, common, replay, rejects };
}

test('replay rejects caches in every checkout before creating directories', async (t) => {
  const { root, primary, linked, sibling, replay, rejects } = await replayFixture(t, 'standard');
  await t.test('primary checkout', () => rejects(primary));
  await t.test('current linked checkout', () => rejects(linked));
  await t.test('sibling checkout', () => rejects(sibling));
  await t.test('external symlink into a sibling subdirectory', async () => {
    const [nested, alias] = [join(sibling, 'nested'), join(root, 'alias')];
    await mkdir(nested);
    await symlink(nested, alias, 'dir');
    await rejects(alias);
  });
  await t.test('allows an external cache sharing the checkout name prefix', async () => {
    const c = linked + '-cache';
    const { exitCode, report } = await replay(c);
    assert.equal(exitCode, 2);
    assert.partialDeepStrictEqual(report, { schemaVersion: 1, status: 'missing' });
    assert.deepEqual(await readdir(join(c, 'replay')), []);
  });
});

test('replay rejects a cache in the separate common Git directory before creating it', async (t) => {
  const { common, rejects } = await replayFixture(t, 'separate');
  await rejects(common);
});
