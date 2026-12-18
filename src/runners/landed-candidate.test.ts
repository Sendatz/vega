import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { tryExecGitSyncInProcess } from '../core/git.js';
import { withLandedCandidate } from './landed-candidate.js';

describe('landed candidate', () => {
const inherited = process.env;
before(() => {
  process.env = {
    ...Object.fromEntries(Object.entries(inherited).filter(([name]) => !name.startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_CONFIG_KEY_1: 'core.attributesFile', GIT_CONFIG_VALUE_1: '/dev/null',
  };
});
after(() => { process.env = inherited; });

function git(cwd: string, ...args: string[]): string {
  const full = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args];
  const fast = tryExecGitSyncInProcess(cwd, full);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', full, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function fixture(t: TestContext, format: 'sha1' | 'sha256' = 'sha1') {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const root = await realpath(await mkdtemp(join(cache, 'landed-candidate-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'repo');
  const cacheRoot = join(root, 'external cache');
  git(root, 'init', '-q', '--template=', `--object-format=${format}`, '-b', 'main', repoRoot);
  git(repoRoot, 'config', 'uploadpack.allowFilter', 'true');
  await writeFile(join(repoRoot, 'old.txt'), 'original');
  git(repoRoot, 'add', 'old.txt');
  git(repoRoot, 'commit', '-qm', 'initial');
  const clone = (name: string, ...args: string[]) => {
    git(root, 'clone', '-q', '--template=', ...args, pathToFileURL(repoRoot).href, name);
    return join(root, name);
  };
  const merge = async () => {
    git(repoRoot, 'switch', '-qc', 'feature');
    git(repoRoot, 'mv', 'old.txt', 'new.txt');
    git(repoRoot, 'commit', '-qm', 'rename');
    git(repoRoot, 'switch', '-q', 'main');
    await writeFile(join(repoRoot, 'main.txt'), 'trunk');
    git(repoRoot, 'add', 'main.txt');
    git(repoRoot, 'commit', '-qm', 'advance main');
    const parent = git(repoRoot, 'rev-parse', 'HEAD');
    git(repoRoot, 'merge', '-q', '--no-ff', '-m', 'merge', 'feature');
    return { parent, mergeCommitSha: git(repoRoot, 'rev-parse', 'HEAD') };
  };
  return { repoRoot, cacheRoot, clone, merge };
}

async function rejectsWithoutUse(input: Parameters<typeof withLandedCandidate>[0], message: string) {
  let calls = 0;
  await assert.rejects(withLandedCandidate(input, async () => { calls++; }), { message });
  assert.equal(calls, 0);
  assert.equal(existsSync(input.cacheRoot), false);
}

async function packs(repoRoot: string) {
  return (await readdir(join(repoRoot, '.git', 'objects', 'pack'))).sort();
}

test('checks out the landed merge against its first parent without changing a dirty caller', async (t) => {
  const { repoRoot, cacheRoot, merge } = await fixture(t);
  const caller = git(repoRoot, 'rev-parse', 'HEAD');
  const { parent, mergeCommitSha } = await merge();
  git(repoRoot, 'switch', '-q', '--detach', caller);
  await writeFile(join(repoRoot, 'old.txt'), 'dirty');
  await writeFile(join(repoRoot, 'new.txt'), 'untracked');
  const result = await withLandedCandidate({ repoRoot, cacheRoot, mergeCommitSha }, async (candidate) => {
    assert.equal(dirname(candidate.repoRoot), cacheRoot);
    assert.equal(candidate.baseSha, parent);
    assert.equal(candidate.trunkSha, parent);
    assert.equal(candidate.headSha, mergeCommitSha);
    assert.equal(candidate.candidateSha, mergeCommitSha);
    assert.equal(candidate.candidateTreeSha, git(repoRoot, 'rev-parse', `${mergeCommitSha}^{tree}`));
    assert.deepEqual(candidate.changedPaths, ['new.txt', 'old.txt']);
    assert.equal(git(candidate.repoRoot, 'rev-parse', 'HEAD'), mergeCommitSha);
    assert.equal(await readFile(join(candidate.repoRoot, 'new.txt'), 'utf8'), 'original');
    assert.equal(await readFile(join(candidate.repoRoot, 'main.txt'), 'utf8'), 'trunk');
    assert.equal(existsSync(join(candidate.repoRoot, 'old.txt')), false);
    return 'inspected';
  });
  assert.equal(result, 'inspected');
  assert.deepEqual(await readdir(cacheRoot), []);
  assert.equal(git(repoRoot, 'rev-parse', 'HEAD'), caller);
  assert.equal(git(repoRoot, 'diff', '--cached', '--name-only'), '');
  assert.equal(await readFile(join(repoRoot, 'old.txt'), 'utf8'), 'dirty');
  assert.equal(await readFile(join(repoRoot, 'new.txt'), 'utf8'), 'untracked');
});

test('propagates the callback error after removing the checkout', async (t) => {
  const { repoRoot, cacheRoot, merge } = await fixture(t);
  const { mergeCommitSha } = await merge();
  const failure = new Error('inspection failed');
  await assert.rejects(withLandedCandidate({ repoRoot, cacheRoot, mergeCommitSha }, async () => {
    throw failure;
  }), (error: unknown) => error === failure);
  assert.deepEqual(await readdir(cacheRoot), []);
});

test('rejects a cache inside the caller before creating it', async (t) => {
  const { repoRoot, merge } = await fixture(t);
  const { mergeCommitSha } = await merge();
  const cacheRoot = join(repoRoot, 'cache');
  await rejectsWithoutUse({ repoRoot, cacheRoot, mergeCommitSha }, `Cache root must be outside the target repository: ${cacheRoot}`);
});

test('leaves partial clone packs untouched when the merge is missing', async (t) => {
  const { cacheRoot, clone, merge } = await fixture(t);
  const repoRoot = clone('partial', '--filter=blob:none');
  const { mergeCommitSha } = await merge();
  const before = await packs(repoRoot);
  assert.equal(git(repoRoot, 'config', 'remote.origin.promisor'), 'true');
  await rejectsWithoutUse({ repoRoot, cacheRoot, mergeCommitSha },
    `Merge commit ${mergeCommitSha} is not present locally. Fetch it and run again.`);
  assert.deepEqual(await packs(repoRoot), before);
});

test('does not fetch missing blobs to materialize a local merge in a partial clone', async (t) => {
  const { cacheRoot, clone, merge } = await fixture(t);
  const { mergeCommitSha } = await merge();
  const repoRoot = clone('partial', '--filter=blob:none', '--no-checkout');
  const before = await packs(repoRoot);
  assert.equal(git(repoRoot, 'rev-parse', 'HEAD'), mergeCommitSha);
  assert.match(git(repoRoot, 'rev-list', '--objects', '--missing=print', 'HEAD'), /^\?/m);
  let calls = 0;
  await assert.rejects(withLandedCandidate({ repoRoot, cacheRoot, mergeCommitSha }, async () => { calls++; }));
  assert.equal(calls, 0);
  assert.deepEqual(await packs(repoRoot), before);
  assert.deepEqual(await readdir(cacheRoot), []);
});

test('rejects a shallow checkout missing the first parent', async (t) => {
  const { cacheRoot, clone, merge } = await fixture(t);
  const { mergeCommitSha } = await merge();
  const repoRoot = clone('shallow', '--depth=1');
  await rejectsWithoutUse({ repoRoot, cacheRoot, mergeCommitSha },
    `The first parent of ${mergeCommitSha} is not present locally.`);
});

test('uses the literal first parent of a grafted SHA-256 merge and rejects its 40-character prefix', async (t) => {
  const { repoRoot, cacheRoot, merge } = await fixture(t, 'sha256');
  const { parent, mergeCommitSha } = await merge();
  assert.equal(mergeCommitSha.length, 64);
  const prefix = mergeCommitSha.slice(0, 40);
  await rejectsWithoutUse({ repoRoot, cacheRoot, mergeCommitSha: prefix },
    `Merge commit ${prefix} is not present locally. Fetch it and run again.`);
  const feature = git(repoRoot, 'rev-parse', 'feature');
  await ensureDir(join(repoRoot, '.git', 'info'));
  await writeFile(join(repoRoot, '.git', 'info', 'grafts'), `${mergeCommitSha} ${feature} ${parent}\n`);
  assert.equal(git(repoRoot, 'rev-parse', 'HEAD^1'), feature);
  const base = await withLandedCandidate({ repoRoot, cacheRoot, mergeCommitSha }, async (candidate) => candidate.baseSha);
  assert.equal(base, parent);
});
});
