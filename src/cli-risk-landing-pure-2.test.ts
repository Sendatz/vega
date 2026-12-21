import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { changedSource, reviewedTask, source, testSource, writeFiles } from './cli-risk-landing.test.fixture.js';

test('deleting a test does not count as a test change', async (t) => {
  const task = await reviewedTask(t, { 'search.js': source, '__tests__/search.js': testSource }, (worktree) => {
    writeFiles(worktree, { 'search.js': changedSource });
    rmSync(join(worktree, '__tests__/search.js'));
  });

  const preview = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(preview.code, 1, `${preview.stdout}\n${preview.stderr}`);
  const { risk } = JSON.parse(preview.stdout);
  assert.deepEqual(risk, { tier: 'medium', decision: 'human-review', reasons: ['non-doc change without test changes'] });
});
