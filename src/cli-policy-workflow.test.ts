import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reproducedTask } from './cli-policy-workflow.test.fixture.js';

test('a task with historical assertion debt passes checks and independent review', async (t) => {
  const { fx, item, assertUntouched } = await reproducedTask(t, 'export const unrelated = 1;\n');

  const checks = await fx.run(['task', 'run-checks', 'task-1']);
  assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
  const checked = item();
  assert.equal(checked.stage, 'checks-passed');
  assert.equal(checked.gate.reproRerun?.exitCode, 0);

  const review = await fx.run([
    'task', 'record-review', 'task-1', '--pass', '--by', 'independent',
    '--evidence', `run-checks exited ${checks.code}: ${checked.gate.summary}; reproduction exited 0`,
  ]);
  assert.equal(review.code, 0, review.stderr);
  assert.equal(item().stage, 'review-passed');
  assertUntouched();
});
