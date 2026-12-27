import assert from 'node:assert/strict';

import test from 'node:test';

import { job, outside, posixOnly, setup } from './cli-mission-schedule.test.fixture.js';

test('job-run enforces --max-diff-lines on the actual diff and preserves ownership checks', posixOnly, async (t) => {
  const { jobRun, reviews } = await setup(t);
  const report = await jobRun([
    job('over', 'write=over.txt:4'),
    job('deletion', 'write=new.txt:3 remove=keep.txt'),
    job('within', 'write=within.txt:3 binary=data.bin'),
    job('outside', 'write=stray.txt', ['owned.txt']),
  ], '--max-diff-lines', '3');

  const over = ['escalate', ['Mission scope budget exceeded', 'changed lines 4 exceed budget 3']];
  assert.equal(report.code, 1);
  assert.deepEqual(report.jobs, [
    ['over', ...over], ['deletion', ...over], ['within', 'approve', []], ['outside', ...outside('stray.txt')],
  ]);
  assert.deepEqual(reviews(), ['within']);
});
