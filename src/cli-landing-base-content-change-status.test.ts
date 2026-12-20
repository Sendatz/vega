import assert from 'node:assert/strict';
import test from 'node:test';
import { fastUpdatedAndReviewed, lib, reviewedTask } from './cli-landing-base.test.fixture.js';

test('a content change after the re-review reports Patch changed in task status', async (t) => {
  const task = await reviewedTask(t);
  await fastUpdatedAndReviewed(task, 'merge');
  task.commit({ 'lib.mjs': lib(2, 'export const VALUE_SCALE = 2;\n') }, 'edit after review');
  const status = await task.succeed('task', 'status');
  assert.match(status.stdout, /Patch changed/);
});
