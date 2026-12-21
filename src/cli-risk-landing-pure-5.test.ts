import assert from 'node:assert/strict';
import test from 'node:test';
import { changedSource, reviewedTask, source, writeFiles } from './cli-risk-landing.test.fixture.js';

test('merge --risk-auto blocks without invoking gh', async (t) => {
  const task = await reviewedTask(t, { 'search.js': source }, (worktree) => {
    writeFiles(worktree, { 'search.js': changedSource });
  });

  const blocked = await task.run('task', 'merge', 'task-1', '--risk-auto', '--json');
  assert.equal(blocked.code, 1, `${blocked.stdout}\n${blocked.stderr}`);
  const { result } = JSON.parse(blocked.stdout);
  assert.equal(result.status, 'blocked');
  assert.match(result.reason, /Risk policy \(medium\/human-review\)/);
  assert.deepEqual(task.ghCalls(), []);
});
