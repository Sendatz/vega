import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyPostMergeJob, type PostMergeJobCause, type PostMergeJobEvidence } from './post-merge-watch.js';

const ran: PostMergeJobEvidence = {
  name: 'check (ubuntu-latest)', attempt: 1, status: 'completed', conclusion: 'success', stepCount: 10, allocationNotice: false,
};
const notAcquired: PostMergeJobEvidence = {
  name: 'check (macos-latest)', attempt: 1, status: 'completed', conclusion: 'cancelled', stepCount: 0, allocationNotice: true,
};

const rows: readonly (readonly [string, PostMergeJobEvidence, PostMergeJobCause])[] = [
  ['J1 success', ran, 'passed'],
  ['J2 success needs no step or notice evidence', { ...ran, stepCount: null, allocationNotice: null }, 'passed'],
  ['J3 queued', { ...ran, status: 'queued', conclusion: null }, 'pending'],
  ['J4 in progress', { ...ran, status: 'in_progress', conclusion: null }, 'pending'],
  ['J5 failure', { ...ran, conclusion: 'failure' }, 'failed'],
  ['J6 timed out', { ...ran, conclusion: 'timed_out' }, 'failed'],
  ['J7 a failure is never treated as not allocated', { ...notAcquired, conclusion: 'failure' }, 'failed'],
  ['J8 cancelled with zero steps and an allocation notice', notAcquired, 'not-allocated'],
  ['J9 cancelled with zero steps and no allocation notice', { ...notAcquired, allocationNotice: false }, 'unproven'],
  ['J10 cancelled with zero steps and unreadable notices', { ...notAcquired, allocationNotice: null }, 'unproven'],
  ['J11 cancelled with unreadable steps and a notice', { ...notAcquired, stepCount: null }, 'unproven'],
  ['J12 cancelled after three steps with a notice', { ...notAcquired, stepCount: 3 }, 'unproven'],
  ['J13 skipped', { ...ran, conclusion: 'skipped' }, 'unproven'],
  ['J14 neutral', { ...ran, conclusion: 'neutral' }, 'unproven'],
  ['J15 action required', { ...ran, conclusion: 'action_required' }, 'unproven'],
  ['J16 startup failure', { ...ran, conclusion: 'startup_failure' }, 'unproven'],
  ['J17 completed without a conclusion', { ...ran, conclusion: null }, 'unproven'],
  ['J18 Cancelled in capitals with full evidence', { ...notAcquired, conclusion: 'Cancelled' }, 'unproven'],
  ['J19 SUCCESS in capitals', { ...ran, conclusion: 'SUCCESS' }, 'unproven'],
  ['J20 queued with a stale failure conclusion', { ...ran, status: 'queued', conclusion: 'failure' }, 'pending'],
  ['J21 not running yet with allocation evidence', { ...notAcquired, status: 'queued' }, 'pending'],
];

for (const [name, job, expected] of rows) {
  test(name, () => assert.equal(classifyPostMergeJob(Object.freeze(job)), expected));
}
