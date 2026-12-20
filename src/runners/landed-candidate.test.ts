import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { withLandedCandidate } from './landed-candidate.js';
import { fixture, git, installLandedCandidateGitEnv, rejectsWithoutUse } from './landed-candidate.test.fixture.js';

describe('landed candidate', () => {
  installLandedCandidateGitEnv();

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
});
