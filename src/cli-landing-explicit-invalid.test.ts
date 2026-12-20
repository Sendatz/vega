import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewedTask } from './cli-landing-explicit.test.fixture.js';

test('an invalid explicit landing trunk does not fall back to the default trunk', async (t) => {
  const task = await reviewedTask(t);
  const result = await task.run('task', 'check-merge', 'task-1', '--trunk', 'origin/missing');
  assert.notEqual(result.code, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /origin\/missing|Could not resolve/);
  const [item] = await task.items();
  assert.equal(item?.stage, 'review-passed');
});
