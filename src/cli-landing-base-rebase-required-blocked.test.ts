import assert from 'node:assert/strict';
import test from 'node:test';
import { notes, reviewedTask } from './cli-landing-base.test.fixture.js';

test('conflicting trunk movement reports Trunk impact: rebase-required', async (t) => {
  const task = await reviewedTask(t, true);
  task.trunkCommit({ 'notes.txt': notes({ 9: ' (trunk)' }) });
  const blocked = await task.checkMerge();
  assert.match(blocked.stdout, /^Trunk impact: rebase-required$/m);
});
