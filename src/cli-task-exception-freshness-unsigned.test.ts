import assert from 'node:assert/strict';
import test from 'node:test';
import { assertStillReady, checkedTask } from './cli-task-exception-freshness.test.fixture.js';

test('leaves a checked task without an exception ready', async (t) => {
  const s = await checkedTask(t, false);
  assert.equal((await s.run(['config', 'set', 'policy-preset', 'strict'])).code, 0);
  await assertStillReady(s);
});
