import assert from 'node:assert/strict';
import test from 'node:test';
import { caller, reviewedTask } from './cli-landing-explicit.test.fixture.js';

test('a moved head with a changed caller is not carried on the explicit landing trunk', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  task.update();
  for (let index = 0; index < 2; index += 1) {
    const result = await task.checkMerge();
    assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(`${result.stdout}\n${result.stderr}`, /Fresh independent verification is required|in stage in-progress/);
  }
});
