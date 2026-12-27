import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execFixtureGit } from '../core/git-setup.test.fixture.js';
import { execGit } from '../core/git.js';
import { withAmbientEnv } from '../core/signing-env.js';
import type { FeatureMapEntry } from '../types.js';
import { resolveFeatureScope } from './feature-scope.js';

const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
};
const run = <T>(fn: (t: TestContext) => Promise<T>) => (t: TestContext) => withAmbientEnv(env, () => fn(t));

const p1 = { id: 'previous', driverId: 'cli', coveredFiles: ['old view.ts'], required: true };
const p2 = { id: 'optional', driverId: 'cli', coveredFiles: ['guide.md'] };
const p3 = { id: 'current', driverId: 'cli', coveredFiles: ['./new views'], required: true };
const other = { id: 'unrelated', driverId: 'cli', coveredFiles: ['other'], required: true };
const featureMap: readonly FeatureMapEntry[] = [p1, other, p2, p3];
const changedPaths = ['guide.md', 'new views extra.ts', 'new views/page one.ts', 'old view.ts'];

async function fixture(t: TestContext) {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const dir = await mkdtemp(join(await realpath(cache), 'feature scope-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repoRoot = join(dir, 'target repo');
  const cacheRoot = join(dir, 'target repo cache');
  await mkdir(repoRoot);
  execFixtureGit(repoRoot, ['init', '-q', '-b', 'main']);
  const git = (...args: string[]) => execGit(repoRoot, args);
  const commit = async (msg: string): Promise<string> => {
    await git('add', '--all');
    await git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', msg);
    return (await git('rev-parse', 'HEAD')).trim();
  };
  await writeFile(join(repoRoot, 'old view.ts'), 'original view\n');
  const baseSha = await commit('base');
  await mkdir(join(repoRoot, 'new views'));
  await rename(join(repoRoot, 'old view.ts'), join(repoRoot, 'new views/page one.ts'));
  await writeFile(join(repoRoot, 'new views extra.ts'), 'outside directory\n');
  await writeFile(join(repoRoot, 'guide.md'), 'guide\n');
  const headSha = await commit('move view');
  return { dir, input: { repoRoot, cacheRoot, baseSha, headSha, featureMap } };
}

async function snap(root: string) {
  const files: Record<string, Buffer | null> = {};
  for (const e of await readdir(root, { recursive: true, withFileTypes: true })) {
    const p = join(e.parentPath, e.name);
    files[p] = e.isFile() ? await readFile(p) : null;
  }
  return { contents: files };
}

test('scope resolves exact commits, preserves map order across a rename and leaves local changes intact', run(async (t) => {
  const { dir, input } = await fixture(t);
  const { repoRoot, cacheRoot, baseSha, headSha } = input;
  const alias = join(dir, 'repo alias');
  await symlink(repoRoot, alias, 'dir');
  await writeFile(join(repoRoot, 'guide.md'), 'staged change\n');
  await execGit(repoRoot, ['add', 'guide.md']);
  await writeFile(join(repoRoot, 'guide.md'), 'local edit\n');
  await writeFile(join(repoRoot, 'scratch.txt'), 'untracked\n');
  const prev = await snap(repoRoot);

  const scope = await resolveFeatureScope({ ...input, repoRoot: alias, baseSha: 'HEAD^', headSha: 'HEAD' });

  assert.deepEqual(scope, {
    root: repoRoot, cache: cacheRoot, headMatches: true, selected: [p1, p2, p3],
    summary: { baseSha, headSha, changedPaths, uncoveredPaths: ['new views extra.ts'], requiredFeatureIds: ['previous', 'current'] },
  });
  assert.deepEqual(await snap(repoRoot), prev);
  assert.equal(existsSync(cacheRoot), false);
}));

test('a mismatched checkout is reported even when no feature covers the evaluated commits', run(async (t) => {
  const { input } = await fixture(t);
  const { repoRoot, cacheRoot, headSha: baseSha, baseSha: headSha } = input;
  const prev = await snap(repoRoot);

  const mapped = await resolveFeatureScope({ ...input, baseSha, headSha });
  assert.equal(mapped.headMatches, false);
  assert.deepEqual(mapped.selected, [p1, p2, p3]);

  const scope = await resolveFeatureScope({ ...input, baseSha, headSha, featureMap: [other] });
  assert.deepEqual(scope, {
    root: repoRoot, cache: cacheRoot, headMatches: false, selected: [],
    summary: { baseSha, headSha, changedPaths, uncoveredPaths: changedPaths, requiredFeatureIds: [] },
  });
  assert.deepEqual(await snap(repoRoot), prev);
  assert.equal(existsSync(cacheRoot), false);
}));

test('an empty diff resolves a sibling cache alias without creating the requested directory', run(async (t) => {
  const { dir, input } = await fixture(t);
  const alias = join(dir, 'cache alias');
  await mkdir(input.cacheRoot);
  await symlink(input.cacheRoot, alias, 'dir');
  const scope = await resolveFeatureScope({ ...input, baseSha: input.headSha, cacheRoot: join(alias, 'new') });
  assert.deepEqual(scope, {
    root: input.repoRoot, cache: join(input.cacheRoot, 'new'), headMatches: true, selected: [],
    summary: { baseSha: input.headSha, headSha: input.headSha, changedPaths: [], uncoveredPaths: [], requiredFeatureIds: [] },
  });
  assert.deepEqual(await readdir(input.cacheRoot), []);
}));

test('an absent commit or a tree object cannot supply a revision', run(async (t) => {
  const { input } = await fixture(t);
  const prev = await snap(input.repoRoot);
  await assert.rejects(resolveFeatureScope({ ...input, baseSha: '0'.repeat(40) }));
  await assert.rejects(resolveFeatureScope({ ...input, headSha: 'HEAD^{tree}' }));
  assert.deepEqual(await snap(input.repoRoot), prev);
  assert.equal(existsSync(input.cacheRoot), false);
}));

test('cache paths equal to or inside the checkout are rejected through parent aliases too', run(async (t) => {
  const { dir, input } = await fixture(t);
  const alias = join(dir, 'parent alias');
  await symlink(input.repoRoot, alias, 'dir');
  const prev = await snap(input.repoRoot);
  for (const root of [input.repoRoot, alias]) {
    for (const cacheRoot of [root, join(root, 'not yet created', 'cache')]) {
      await assert.rejects(resolveFeatureScope({ ...input, cacheRoot }), /outside the target worktree/);
    }
  }
  assert.deepEqual(await snap(input.repoRoot), prev);
}));
