import assert from 'node:assert/strict';
import test from 'node:test';
import { caller, reviewedTask } from './cli-landing-base.test.fixture.js';

test('a pinned-base task reports check-merge-result before incorporating trunk', async (t) => {
  const task = await reviewedTask(t, false, true);
  task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  const first = await task.run('task', 'check-merge', 'task-1', '--trunk', 'origin/main', '--json');
  assert.equal((JSON.parse(first.stdout) as { impact: { action: string } }).impact.action, 'check-merge-result');
  task.update('merge');
  await task.succeed('task', 'status');
});
