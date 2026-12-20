import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewedTask } from './cli-pr-task-exception.test.fixture.js';

test('task merge admits and merges the task holding the policy exception', async (t) => {
  const s = await reviewedTask(t, 'export const read = (x?: number): number => x!;\n');
  assert.ok(s.record.exception);

  s.reset();
  const merged = await s.cli(['task', 'merge', 'task-1']);
  assert.equal(merged.code, 0, merged.stderr + merged.stdout);
  assert.ok(s.calls().includes('pr merge'), s.calls().join('\n'));
});
