import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { describe, test } from 'node:test';
import { withLandedCandidate } from './landed-candidate.js';
import {
  fixture,
  git,
  hasMissingLooseBlobAtHead,
  installLandedCandidateGitEnv,
  packs,
  rejectsWithoutUse,
} from './landed-candidate.test.fixture.js';

describe('landed candidate', () => {
  installLandedCandidateGitEnv();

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
    assert.equal(hasMissingLooseBlobAtHead(repoRoot), true);
    let calls = 0;
    await assert.rejects(withLandedCandidate({ repoRoot, cacheRoot, mergeCommitSha }, async () => { calls++; }));
    assert.equal(calls, 0);
    assert.deepEqual(await packs(repoRoot), before);
    assert.deepEqual(await readdir(cacheRoot), []);
  });
});
