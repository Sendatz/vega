import assert from 'node:assert/strict';
import test from 'node:test';
import { notes, reviewedTask } from './cli-landing-base.test.fixture.js';

test('a rebase-required task passes check-merge after rebase, re-checks and a fresh review', async (t) => {
  const task = await reviewedTask(t, true);
  task.trunkCommit({ 'notes.txt': notes({ 9: ' (trunk)' }) });
  task.update('rebase');
  await task.rereview();
  const landed = await task.checkMerge();
  assert.equal(landed.code, 0, `${landed.stdout}\n${landed.stderr}`);
  assert.match(landed.stdout, /^Trunk impact: merge$/m);
});
