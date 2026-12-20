import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewedTask } from './cli-landing-explicit.test.fixture.js';

test('a moved head with changed policy is not carried on the explicit landing trunk', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ '.svega.json': '{"policyPreset":"off"}\n' });
  task.update();
  const result = await task.checkMerge();
  assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
  const [item] = await task.items();
  assert.equal(item?.stage, 'in-progress');
  assert.equal(item?.rebases, 0);
});
