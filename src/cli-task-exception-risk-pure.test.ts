import assert from 'node:assert/strict';
import test from 'node:test';
import { EXCEPTED, MANUAL_ONLY, reviewedTask } from './cli-task-exception-risk.test.fixture.js';

test('an exception keeps a stricter risk verdict and its reasons', async (t) => {
  const s = await reviewedTask(t, EXCEPTED, { 'secrets/key.txt': 'placeholder\n' });
  const preview = await s.report('check-merge', 'task-1', '--risk-auto');
  assert.equal(preview.code, 1);
  assert.deepEqual(preview.risk, {
    tier: 'high', decision: 'human-review', reasons: ['protected paths changed: secrets/key.txt', MANUAL_ONLY],
  });
});
