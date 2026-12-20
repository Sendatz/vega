import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { ensureDir } from '../core/cache.js';
import { withLandedCandidate } from './landed-candidate.js';
import {
  fixture,
  git,
  installLandedCandidateGitEnv,
  rejectsWithoutUse,
} from './landed-candidate.test.fixture.js';

describe('landed candidate', () => {
  installLandedCandidateGitEnv();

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
