import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewedTask, source, testSource, writeFiles } from './cli-risk-landing.test.fixture.js';

test('check-merge accepts a tracked filename that is a single space', async (t) => {
  const task = await reviewedTask(t, { 'search.js': source }, (worktree) => {
    writeFiles(worktree, { ' ': 'space\n', 'search.test.js': testSource });
  });

  const preview = await task.run('task', 'check-merge', 'task-1', '--json');
  assert.equal(preview.code, 0, `${preview.stdout}\n${preview.stderr}`);
  assert.ok(JSON.parse(preview.stdout).risk);
});
