import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reproducedTask } from './cli-policy-workflow.test.fixture.js';

test('a new assertion beside historical debt blocks checks and review', async (t) => {
  const { fx, item, assertUntouched } = await reproducedTask(t, 'export const added = (x?: number) => x!;\n');

  const checks = await fx.run(['task', 'run-checks', 'task-1', '--json']);
  assert.equal(checks.code, 1, `${checks.stdout}\n${checks.stderr}`);
  const { outcome }: { outcome: { failure: { failing: string[] } } } = JSON.parse(checks.stdout);
  assert.deepEqual(outcome.failure.failing, ['policy: 1 blocking findings']);
  assert.equal(item().stage, 'in-progress');

  const review = await fx.run([
    'task', 'record-review', 'task-1', '--pass', '--by', 'independent',
    '--evidence', `run-checks exited ${checks.code}: ${outcome.failure.failing.join('; ')}`,
  ]);
  assert.notEqual(review.code, 0);
  assert.match(review.stderr, /Run svega task run-checks task-1 first/);
  assert.equal(item().stage, 'in-progress');
  assertUntouched();
});
