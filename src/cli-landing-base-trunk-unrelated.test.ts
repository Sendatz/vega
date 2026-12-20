import assert from 'node:assert/strict';
import test from 'node:test';
import { fastUpdatedAndReviewed, reviewedTask } from './cli-landing-base.test.fixture.js';

test('trunk moving again with an unrelated file after the re-review still merges', async (t) => {
  const task = await reviewedTask(t);
  await fastUpdatedAndReviewed(task, 'merge');
  task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
  const landed = await task.checkMerge();
  assert.equal(landed.code, 0, `${landed.stdout}\n${landed.stderr}`);
  assert.match(landed.stdout, /^Trunk impact: merge$/m);
});
