import assert from 'node:assert/strict';
import test from 'node:test';
import { genericReview, ledgerBytes, linkPr, rejectedFixture } from './cli-review-task.test.fixture.js';

test('linking a numeric PR after rejection cannot add a positive alias verdict', async (t) => {
  const { fx, env, worktree } = await rejectedFixture(t);
  linkPr(fx, 'task-1', 42);
  const before = ledgerBytes(fx);

  const overwrite = await fx.run(genericReview('#42', 'same content appears fixed'), { env, cwd: worktree });

  assert.notEqual(overwrite.code, 0, overwrite.stdout);
  assert.match(overwrite.stderr, /This change was already rejected\. Modify the change and run checks again\./);
  assert.deepEqual(ledgerBytes(fx), before);
});
