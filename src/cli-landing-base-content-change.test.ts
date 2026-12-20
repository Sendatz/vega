import assert from 'node:assert/strict';
import test from 'node:test';
import { fastUpdatedAndReviewed, lib, reviewedTask } from './cli-landing-base.test.fixture.js';

test('a content change after the re-review invalidates check-merge', async (t) => {
  const task = await reviewedTask(t);
  await fastUpdatedAndReviewed(task, 'merge');
  task.commit({ 'lib.mjs': lib(2, 'export const VALUE_SCALE = 2;\n') }, 'edit after review');
  const stale = await task.checkMerge();
  assert.equal(stale.code, 1, `${stale.stdout}\n${stale.stderr}`);
  assert.match(stale.stderr, /Cannot check merge for task-1 in stage in-progress/);
});
