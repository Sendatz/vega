import assert from 'node:assert/strict';
import test from 'node:test';
import { assertDemoted, checkedTask } from './cli-task-exception-freshness.test.fixture.js';

test('stops inviting a reviewer once the signer root is revoked', async (t) => {
  const s = await checkedTask(t, true);
  const env = { ...s.env, SVEGA_AUTHORIZED_ROOTS: 'another-root' };
  const direct = await s.review(env);
  assert.equal(direct.code, 1, direct.stdout);
  assert.match(direct.stderr, /Root authorization/u);
  assert.equal((await s.stored()).stage, 'checks-passed');
  await assertDemoted(s, env, 'next');
});
