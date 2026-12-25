import assert from 'node:assert/strict';

import test from 'node:test';

import { job, posixOnly, setup } from './cli-mission-schedule.test.fixture.js';

test('job-run missing scope matches plan-waves with an explicit empty scope', posixOnly, async (t) => {
  const { assertParity, events } = await setup(t);
  await assertParity([job('unknown-scope', 'inspect WAIT'), job('other', 'inspect WAIT', ['other.txt'])], [['unknown-scope'], ['other']]);
  assert.deepEqual(events(), ['start unknown-scope', 'end unknown-scope', 'start other', 'end other']);
});
