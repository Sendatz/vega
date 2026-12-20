import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewedTask } from './cli-landing-carry.test.fixture.js';

test('a detached checkout of the bound task head keeps its verdict valid', async (t) => {
  const task = await reviewedTask(t);
  task.git('checkout', '--detach', 'HEAD');

  const observed = await task.checkMerge();
  assert.equal(observed.code, 0, `${observed.stdout}\n${observed.stderr}`);
  assert.match(observed.stdout, /^Trunk impact: merge$/m);
});
