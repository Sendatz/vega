import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from './core/cache.js';
import { tryExecGitSyncInProcess } from './core/git.js';

const { runVegaReplay }: {
  runVegaReplay: (o: { repoRoot: string; env: NodeJS.ProcessEnv; argv: string[] }) => { exitCode: number; report: unknown };
} = await import(new URL('../scripts/vega-replay.mjs', import.meta.url).href);

async function replayFixture(t: TestContext, layout: 'standard' | 'separate') {
  const cr = resolveCacheRoot();
  await ensureDir(cr);
  const root = await mkdtemp(join(resolve(cr), 'replay location-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [primary, linked, sibling, common] = ['primary', 'linked', 'sibling', 'common'].map((n) => join(root, n)) as [string, string, string, string];
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: root, TMPDIR: root,
    NODE_COMPILE_CACHE: join(cr, 'v8-compile-cache'),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
  };
  const git = (...a: string[]) => assert.notEqual(
    tryExecGitSyncInProcess(root, ['-c', 'user.name=F', '-c', 'user.email=f@e.invalid', ...a], env), undefined,
  );
  git('init', '-q', '--template=', '-b', 'main', primary);
  git('-C', primary, 'commit', '-qm', 'base', '--allow-empty');
  for (const p of [linked, sibling]) git('-C', primary, 'worktree', 'add', '-q', '--detach', p);
  if (layout === 'separate') {
    await rename(join(primary, '.git'), common);
    const rc = await realpath(common);
    await writeFile(join(primary, '.git'), `gitdir: ${rc}\n`);
    for (const [k, d] of [['linked', linked], ['sibling', sibling]] as const) {
      await writeFile(join(d, '.git'), `gitdir: ${join(rc, 'worktrees', k)}\n`);
    }
  }
  const replay = async (c: string) => runVegaReplay({ repoRoot: linked, env: { ...env, SVEGA_CACHE_DIR: c }, argv: [] });
  async function rejects(dir: string) {
    const c = join(dir, 'new-cache');
    const err = 'The cache directory must be outside the repository.';
    assert.deepEqual(await replay(c), { exitCode: 1, report: { schemaVersion: 1, status: 'error', error: err } });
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
