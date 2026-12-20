import assert from 'node:assert/strict';
import test from 'node:test';
import { caller, fastUpdatedAndReviewed, reviewedTask } from './cli-landing-base.test.fixture.js';

test('trunk moving again after the re-review still reports its impact', async (t) => {
  const callerTask = await reviewedTask(t);
  await fastUpdatedAndReviewed(callerTask, 'merge');
  callerTask.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\nexport const quadrupled = () => value() * 4;\n") });
  const impacted = await callerTask.checkMerge();
  assert.equal(impacted.code, 1, `${impacted.stdout}\n${impacted.stderr}`);
  assert.match(impacted.stdout, /^Trunk impact: check-merge-result$/m);
  assert.match(impacted.stdout, /^Changed callers: caller\.mjs$/m);
});
