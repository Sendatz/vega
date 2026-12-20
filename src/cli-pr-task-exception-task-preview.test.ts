import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewedTask } from './cli-pr-task-exception.test.fixture.js';

test('task check-merge previews the task holding the policy exception', async (t) => {
  const s = await reviewedTask(t, 'export const read = (x?: number): number => x!;\n');
  assert.ok(s.record.exception);

  s.reset();
  const preview = await s.cli(['task', 'check-merge', 'task-1']);
  assert.equal(preview.code, 0, preview.stderr + preview.stdout);
});
