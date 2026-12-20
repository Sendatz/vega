import assert from 'node:assert/strict';
import test from 'node:test';
import { genericReview, ledgerBytes, rejectedFixture } from './cli-review-task.test.fixture.js';

test('inverse modern and legacy work aliases cannot overwrite a prelinked numeric rejection', async (t) => {
  const { fx, env, worktree } = await rejectedFixture(t, 42);
  const before = ledgerBytes(fx);

  for (const prRef of ['work:task-1', 'work:w1']) {
    const overwrite = await fx.run(genericReview(prRef, 'same content appears fixed'), { env, cwd: worktree });
    assert.notEqual(overwrite.code, 0, overwrite.stdout);
    assert.match(overwrite.stderr, /This change was already rejected\. Modify the change and run checks again\./);
  }
  assert.deepEqual(ledgerBytes(fx), before);
});
