import assert from 'node:assert/strict';
import test from 'node:test';
import { genericReview, ledgerBytes, rejectedFixture } from './cli-review-task.test.fixture.js';

test('a prelinked numeric PR rejection cannot be overwritten through a hash alias', async (t) => {
  const { fx, env, worktree } = await rejectedFixture(t, 42);
  const before = ledgerBytes(fx);

  const overwrite = await fx.run(genericReview('#42', 'same content appears fixed'), { env, cwd: worktree });

  assert.notEqual(overwrite.code, 0, overwrite.stdout);
  assert.match(overwrite.stderr, /This change was already rejected\. Modify the change and run checks again\./);
  assert.deepEqual(ledgerBytes(fx), before);

  const selfReview = await fx.run([
    'pr', 'record-review', '--pr', '#42', '--owner', 'alternate-owner', '--verifier', 'builder',
    '--decision', 'pass', '--summary', 'owner uses an alternate author', '--evidence', 'exercised the reviewed head',
  ], { env, cwd: worktree });
  assert.notEqual(selfReview.code, 0, selfReview.stdout);
  assert.match(selfReview.stderr, /Reviewer must differ from the owner \(builder\)\./);
  assert.deepEqual(ledgerBytes(fx), before);
});
