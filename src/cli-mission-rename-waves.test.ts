import assert from 'node:assert/strict';

import test from 'node:test';

import { job, posixOnly, setup } from './cli-mission-schedule.test.fixture.js';

import { recordAlarms } from './core/lock-queue.test.fixture.js';

test('plan-waves and job-run account for both paths of a rename declaration', posixOnly, async (t) => {
  const { assertParity } = await setup(t);
  const { alarms } = recordAlarms(t);
  await assertParity([
    job('rename', 'inspect', ['old.txt', 'new.txt']),
    job('old-side', 'inspect PAIR', ['old.txt']),
    job('new-side', 'inspect PAIR', ['new.txt']),
  ], [['rename'], ['old-side', 'new-side']]);
  assert.equal(alarms().pending, 0, 'no queue alarm may outlive the jobs');
});
