import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewedTask } from './cli-landing-explicit.test.fixture.js';

test('an explicit trunk containing the head does not replace default ancestry when remote control is unavailable', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
  task.update();
  const head = task.git('rev-parse', 'HEAD');
  task.git('push', 'origin', 'HEAD:refs/heads/release');
  assert.equal(task.git('merge-base', head, 'origin/release'), head);
  assert.notEqual(task.git('merge-base', head, 'origin/main'), head);
  task.useUnavailableGh();
  const result = await task.run('task', 'check-merge', 'task-1', '--trunk', 'origin/release');
  assert.notEqual(result.code, 0);
  const [item] = await task.items();
  assert.notEqual(item?.stage, 'merged');
});
