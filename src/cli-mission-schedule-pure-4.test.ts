import assert from 'node:assert/strict';

import test from 'node:test';

import { job, posixOnly, setup } from './cli-mission-schedule.test.fixture.js';

test('job-run skips descendants of a failed dependency without --parallel', posixOnly, async (t) => {
  const { runJobs, events, reviews } = await setup(t);
  const report = await runJobs([
    { ...job('grandchild', 'write=grandchild.txt'), dependsOn: ['child'] },
    { ...job('child', 'write=child.txt'), dependsOn: ['parent'] },
    job('parent', 'write=parent.txt REJECT'),
    job('solo', 'write=solo.txt'),
  ]);

  assert.equal(report.code, 1);
  assert.deepEqual(report.jobs.map(({ jobId, verdict, attempts }) => [jobId, verdict, attempts.length]), [
    ['grandchild', 'escalate', 0], ['child', 'escalate', 0], ['parent', 'escalate', 1], ['solo', 'approve', 1],
  ]);
  assert.deepEqual(report.jobs.slice(0, 2).map(({ summary }) => summary),
    ['Skipped: dependency child did not pass', 'Skipped: dependency parent did not pass']);
  assert.deepEqual(events(), ['start parent', 'end parent', 'start solo', 'end solo']);
  assert.deepEqual(reviews(), ['parent', 'solo']);
});
