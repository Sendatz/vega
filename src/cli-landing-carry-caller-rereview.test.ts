import assert from 'node:assert/strict';
import test from 'node:test';
import { caller, reviewedTask } from './cli-landing-carry.test.fixture.js';

test('a carried verdict withheld after caller drift merges after a fresh re-review', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  task.update('merge');
  const observed = await task.checkMerge();
  assert.equal(observed.code, 1, `${observed.stdout}\n${observed.stderr}`);
  await task.rereview();
  const reviewed = await task.checkMerge();
  assert.equal(reviewed.code, 0, `${reviewed.stdout}\n${reviewed.stderr}`);
  assert.match(reviewed.stdout, /^Trunk impact: merge$/m);
});
