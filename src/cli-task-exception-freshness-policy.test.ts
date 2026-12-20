import assert from 'node:assert/strict';
import test from 'node:test';
import { assertDemoted, checkedTask } from './cli-task-exception-freshness.test.fixture.js';

test('stops inviting a reviewer once the repository policy preset changes', async (t) => {
  const s = await checkedTask(t, true);
  assert.equal((await s.run(['config', 'set', 'policy-preset', 'strict'])).code, 0);
  const direct = await s.review();
  assert.equal(direct.code, 1, direct.stdout);
  assert.match(direct.stderr, /policy changed/u);
  await assertDemoted(s, s.env, 'status');
});
