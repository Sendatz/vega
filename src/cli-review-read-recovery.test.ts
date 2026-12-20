import assert from 'node:assert/strict';
import test from 'node:test';
import { commitAdmission, runJson, seedLateLinkedRejection } from './cli-review-read.test.fixture.js';

test('late-linked rejected work preserves unlinked PR approvals and admits corrected commits', async (t) => {
  const { fx, env, worktree, rejectedHead } = await seedLateLinkedRejection(t, ['73', '74']);

  const unlinked = await runJson(fx, ['pr', 'check-review', '--pr', '74'], worktree, env, 0);
  assert.equal(unlinked.valid, true);

  const correctedHead = commitAdmission(fx, worktree, 'corrected');
  assert.notEqual(correctedHead, rejectedHead);
  const correctedApproval = await fx.run([
    'verdict', 'record', '--pr', '73', '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', 'pass', '--summary', 'observed the corrected behavior', '--evidence', 'exercised the corrected CLI candidate',
  ], { cwd: worktree, env });
  assert.equal(correctedApproval.code, 0, correctedApproval.stderr);
  const corrected = await runJson(fx, ['pr', 'check-review', '--pr', '73'], worktree, env, 0);
  assert.equal(corrected.valid, true);
});
