import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { withCandidate } from './candidate.js';
import {
  commit,
  diverge,
  enterCandidateGitEnv,
  fixture,
  git,
  leaveCandidateGitEnv,
} from './candidate.test.fixture.js';

before(() => enterCandidateGitEnv());
after(() => leaveCandidateGitEnv());

test('uses the real head when the merged tree equals the head tree', async (t) => {
  const { repo, input, base } = await fixture(t);
  git(repo, 'checkout', '-q', 'topic');
  const head = await commit(repo, { 'shared.txt': 's\n' });
  const divergent = await diverge(repo, { 'shared.txt': 's\n' });
  git(repo, 'checkout', '-q', '-b', 'ahead', head);
  const containing = await commit(repo, {});
  for (const trunk of [divergent, containing]) {
    await withCandidate({ ...input, baseSha: base, headSha: head, trunkSha: trunk }, async (c) => {
      assert.equal(c.candidateSha, head);
      assert.equal(c.candidateTreeSha, git(repo, 'rev-parse', `${head}^{tree}`));
      assert.equal(git(c.repoRoot, 'rev-parse', 'HEAD'), head);
    });
  }
});
