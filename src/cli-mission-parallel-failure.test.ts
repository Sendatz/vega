import assert from 'node:assert/strict';

import test from 'node:test';

import { job, posixOnly, setup } from './cli-mission-schedule.test.fixture.js';

import { recordAlarms } from './core/lock-queue.test.fixture.js';

test('job-run runs independent jobs together and never dispatches descendants of a failed job', posixOnly, async (t) => {
  const { runJobs, events, reviews } = await setup(t);
  const { alarms } = recordAlarms(t);
  const report = await runJobs([
    { ...job('grandchild', 'write=grandchild.txt', ['grandchild.txt']), dependsOn: ['child'] },
    { ...job('child', 'write=child.txt', ['child.txt']), dependsOn: ['parent'] },
    job('parent', 'write=parent.txt PAIR REJECT', ['parent.txt']),
    job('solo', 'write=solo.txt PAIR', ['solo.txt']),
  ], '--parallel', '2');

  assert.equal(report.code, 1);
  assert.deepEqual(report.jobs.map(({ jobId, verdict, attempts }) => [jobId, verdict, attempts.length]), [
    ['grandchild', 'escalate', 0], ['child', 'escalate', 0], ['parent', 'escalate', 1], ['solo', 'approve', 1],
  ]);
  assert.deepEqual(report.jobs.slice(0, 2).map(({ summary }) => summary),
    ['Skipped: dependency child did not pass', 'Skipped: dependency parent did not pass']);
  assert.deepEqual(events().slice(0, 2).sort(), ['start parent', 'start solo']);
  assert.deepEqual(events().slice(2).sort(), ['end parent', 'end solo']);
  assert.deepEqual(reviews().sort(), ['parent', 'solo']);
  assert.equal(alarms().pending, 0, 'no queue alarm may outlive the jobs');
});
