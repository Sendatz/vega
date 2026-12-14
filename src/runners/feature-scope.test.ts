import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit } from '../core/git.js';
import type { FeatureMapEntry } from '../types.js';
import { resolveFeatureScope } from './feature-scope.js';
import { worktreeState } from './feature-tree-state.js';

for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
process.env['GIT_CONFIG_GLOBAL'] = '/dev/null';
process.env['GIT_CONFIG_NOSYSTEM'] = '1';

const previous = { id: 'previous', driverId: 'cli', coveredFiles: ['old view.ts'], required: true };
const optional = { id: 'optional', driverId: 'cli', coveredFiles: ['guide.md'] };
const current = { id: 'current', driverId: 'cli', coveredFiles: ['./new views'], required: true };
const unrelated = { id: 'unrelated', driverId: 'cli', coveredFiles: ['other'], required: true };
const featureMap: readonly FeatureMapEntry[] = [previous, unrelated, optional, current];
const changedPaths = ['guide.md', 'new views extra.ts', 'new views/page one.ts', 'old view.ts'];

async function fixture(t: TestContext) {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const directory = await mkdtemp(join(await realpath(cache), 'feature scope-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repoRoot = join(directory, 'target repo');
  const cacheRoot = join(directory, 'target repo cache');
  await execGit(directory, ['init', '-q', repoRoot]);
  const git = (...args: string[]) => execGit(repoRoot, args);
  async function commit(message: string): Promise<string> {
    await git('add', '--all');
    await git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message);
    return (await git('rev-parse', 'HEAD')).trim();
  }
  await writeFile(join(repoRoot, 'old view.ts'), 'original view\n');
  const baseSha = await commit('base');
  await mkdir(join(repoRoot, 'new views'));
  await rename(join(repoRoot, 'old view.ts'), join(repoRoot, 'new views/page one.ts'));
  await writeFile(join(repoRoot, 'new views extra.ts'), 'outside directory\n');
  await writeFile(join(repoRoot, 'guide.md'), 'guide\n');
  const headSha = await commit('move view');
  return { directory, input: { repoRoot, cacheRoot, baseSha, headSha, featureMap } };
}

async function snapshot(root: string) {
  const contents: Record<string, Buffer | null> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    contents[path] = entry.isFile() ? await readFile(path) : null;
  }
  return { status: await worktreeState(root), contents };
}

test('scope resolves exact commits, preserves map order across a rename and leaves local changes intact', async (t) => {
  const { directory, input } = await fixture(t);
  const { repoRoot, cacheRoot, baseSha, headSha } = input;
  const alias = join(directory, 'repo alias');
  await symlink(repoRoot, alias, 'dir');
  await writeFile(join(repoRoot, 'guide.md'), 'staged change\n');
  await execGit(repoRoot, ['add', 'guide.md']);
  await writeFile(join(repoRoot, 'guide.md'), 'local edit\n');
  await writeFile(join(repoRoot, 'scratch.txt'), 'untracked\n');
  const before = await snapshot(repoRoot);

  const scope = await resolveFeatureScope({ ...input, repoRoot: alias, baseSha: 'HEAD^', headSha: 'HEAD' });

  assert.deepEqual(scope, {
    root: repoRoot, cache: cacheRoot, headMatches: true, selected: [previous, optional, current],
    summary: { baseSha, headSha, changedPaths, uncoveredPaths: ['new views extra.ts'], requiredFeatureIds: ['previous', 'current'] },
  });
  assert.deepEqual(await snapshot(repoRoot), before);
  assert.equal(existsSync(cacheRoot), false);
});

test('a mismatched checkout is reported even when no feature covers the evaluated commits', async (t) => {
  const { input } = await fixture(t);
  const { repoRoot, cacheRoot } = input;
  const baseSha = input.headSha;
  const headSha = input.baseSha;
  const before = await snapshot(repoRoot);

  const mapped = await resolveFeatureScope({ ...input, baseSha, headSha });
  assert.equal(mapped.headMatches, false);
  assert.deepEqual(mapped.selected, [previous, optional, current]);

  const scope = await resolveFeatureScope({ ...input, baseSha, headSha, featureMap: [unrelated] });
  assert.deepEqual(scope, {
    root: repoRoot, cache: cacheRoot, headMatches: false, selected: [],
    summary: { baseSha, headSha, changedPaths, uncoveredPaths: changedPaths, requiredFeatureIds: [] },
  });
  assert.deepEqual(await snapshot(repoRoot), before);
  assert.equal(existsSync(cacheRoot), false);
});

test('an empty diff resolves a sibling cache alias without creating the requested directory', async (t) => {
  const { directory, input } = await fixture(t);
  const alias = join(directory, 'cache alias');
  await mkdir(input.cacheRoot);
  await symlink(input.cacheRoot, alias, 'dir');
  const scope = await resolveFeatureScope({ ...input, baseSha: input.headSha, cacheRoot: join(alias, 'new') });
  assert.deepEqual(scope, {
    root: input.repoRoot, cache: join(input.cacheRoot, 'new'), headMatches: true, selected: [],
    summary: { baseSha: input.headSha, headSha: input.headSha, changedPaths: [], uncoveredPaths: [], requiredFeatureIds: [] },
  });
  assert.deepEqual(await readdir(input.cacheRoot), []);
});

test('an absent commit or a tree object cannot supply a revision', async (t) => {
  const { input } = await fixture(t);
  const before = await snapshot(input.repoRoot);
  await assert.rejects(resolveFeatureScope({ ...input, baseSha: '0'.repeat(40) }));
  await assert.rejects(resolveFeatureScope({ ...input, headSha: 'HEAD^{tree}' }));
  assert.deepEqual(await snapshot(input.repoRoot), before);
  assert.equal(existsSync(input.cacheRoot), false);
});

test('cache paths equal to or inside the checkout are rejected through parent aliases too', async (t) => {
  const { directory, input } = await fixture(t);
  const alias = join(directory, 'parent alias');
  await symlink(input.repoRoot, alias, 'dir');
  const before = await snapshot(input.repoRoot);
  for (const root of [input.repoRoot, alias]) {
    for (const cacheRoot of [root, join(root, 'not yet created', 'cache')]) {
      await assert.rejects(resolveFeatureScope({ ...input, cacheRoot }), /outside the target worktree/);
    }
  }
  assert.deepEqual(await snapshot(input.repoRoot), before);
});
