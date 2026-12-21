import assert from 'node:assert/strict';

import test from 'node:test';

import { job, posixOnly, setup } from './cli-mission-schedule.test.fixture.js';

test('job-run orders dependencies without --parallel', posixOnly, async (t) => {
  const { jobRun, events, reviews } = await setup(t);
  const report = await jobRun([
    { ...job('child', 'write=child.txt'), dependsOn: ['parent'] },
    job('parent', 'write=parent.txt'),
  ]);

  assert.deepEqual(report, { code: 0, jobs: [['child', 'approve', []], ['parent', 'approve', []]] });
  assert.deepEqual(events(), ['start parent', 'end parent', 'start child', 'end child']);
  assert.deepEqual(reviews(), ['parent', 'child']);
});

test('job-run missing scope matches plan-waves with an explicit empty scope', posixOnly, async (t) => {
  const { assertParity } = await setup(t);
  await assertParity([job('unknown-scope', 'inspect'), job('other', 'inspect', ['other.txt'])], [['unknown-scope'], ['other']]);
});
