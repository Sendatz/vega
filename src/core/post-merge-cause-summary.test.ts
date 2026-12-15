import assert from 'node:assert/strict';
import test from 'node:test';
import {
  summarizePostMergeCauses,
  type PostMergeCauseSummary,
  type PostMergeJobEvidence,
} from './post-merge-watch.js';

const MAC = 'check (macos-latest)';
const LINUX = 'check (ubuntu-latest)';

function job(name: string, conclusion: string | null, attempt = 1, extra: Partial<PostMergeJobEvidence> = {}): PostMergeJobEvidence {
  return Object.freeze({ name, attempt, status: 'completed', conclusion, stepCount: 10, allocationNotice: false, ...extra });
}
const notAcquired = (attempt = 1): PostMergeJobEvidence =>
  job(MAC, 'cancelled', attempt, { stepCount: 0, allocationNotice: true });

function summary(status: PostMergeCauseSummary['status'], lists: Partial<Omit<PostMergeCauseSummary, 'status'>> = {}): PostMergeCauseSummary {
  return { status, failed: [], pending: [], unproven: [], notAllocated: [], ...lists };
}

// Post-merge push CI of the 12 merges that `pr watch-post-merge` replays as revert-recommended:
// [pr, run attempt, macOS listed first]. Each had macOS cancelled with 0 steps and the
// "not acquired by Runner" annotation, and Ubuntu successful with 10 steps, in the same attempt.
const observed: readonly (readonly [number, number, boolean])[] = [
  [384, 2, true], [394, 2, true], [403, 1, true], [404, 1, true], [406, 1, false], [408, 1, true],
  [409, 1, false], [412, 1, true], [415, 1, false], [416, 1, true], [425, 1, true], [427, 1, true],
];
for (const [pr, attempt, macFirst] of observed) {
  test(`P0 replay of #${pr}: not allocated, no success, no failure`, () => {
    const mac = notAcquired(attempt);
    const linux = job(LINUX, 'success', attempt);
    const jobs = Object.freeze(macFirst ? [mac, linux] : [linux, mac]);
    assert.deepEqual(summarizePostMergeCauses(jobs, [MAC, LINUX]), summary('not-allocated', { notAllocated: [MAC] }));
  });
}

const rows: readonly (readonly [string, readonly PostMergeJobEvidence[], readonly string[], PostMergeCauseSummary])[] = [
  ['P1 no names means not required, even with a failure', [job(MAC, 'failure')], [], summary('not-required')],
  ['P2 every named job passed', [job(MAC, 'success'), job(LINUX, 'success')], [MAC, LINUX], summary('passed')],
  ['P3 a named job with no observation is pending', [job(MAC, 'success')], [MAC, LINUX], summary('pending', { pending: [LINUX] })],
  ['P4 an executed failure is not hidden by a later allocation failure', [job(MAC, 'failure', 1), notAcquired(2)], [MAC],
    summary('failed', { failed: [MAC] })],
  ['P5 a later success replaces an earlier failure', [job(MAC, 'failure', 1), job(MAC, 'success', 2)], [MAC], summary('passed')],
  ['P6 a later allocation failure replaces an earlier success', [job(MAC, 'success', 1), notAcquired(2)], [MAC],
    summary('not-allocated', { notAllocated: [MAC] })],
  ['P7 an earlier failure stays while the rerun is running', [job(MAC, 'failure', 1), job(MAC, null, 2, { status: 'in_progress' })], [MAC],
    summary('failed', { failed: [MAC] })],
  ['P8 an earlier failure stays after an unexplained cancel', [job(MAC, 'failure', 1), job(MAC, 'cancelled', 2)], [MAC],
    summary('failed', { failed: [MAC] })],
  ['P9 a success and an allocation failure in the same attempt', [job(MAC, 'success'), notAcquired()], [MAC],
    summary('not-allocated', { notAllocated: [MAC] })],
  ['P10 a code failure beside an allocation failure', [notAcquired(), job(LINUX, 'failure')], [MAC, LINUX],
    summary('failed', { failed: [LINUX], notAllocated: [MAC] })],
  ['P11 unproven ranks before not allocated', [notAcquired(), job(LINUX, 'cancelled')], [MAC, LINUX],
    summary('unproven', { unproven: [LINUX], notAllocated: [MAC] })],
  ['P12 pending ranks before unproven', [job(MAC, 'skipped'), job(LINUX, null, 1, { status: 'queued' })], [MAC, LINUX],
    summary('pending', { pending: [LINUX], unproven: [MAC] })],
  ['P13 failed ranks before pending', [job(MAC, null, 1, { status: 'queued' }), job(LINUX, 'timed_out')], [MAC, LINUX],
    summary('failed', { failed: [LINUX], pending: [MAC] })],
  ['P14 lists keep the order of the names', [job(MAC, 'failure'), job(LINUX, 'failure')], [LINUX, MAC],
    summary('failed', { failed: [LINUX, MAC] })],
  ['P15 a repeated name is listed once', [job(MAC, 'failure')], [MAC, MAC], summary('failed', { failed: [MAC] })],
  ['P16 names are matched exactly', [job(MAC, 'success')], [MAC.toUpperCase()], summary('pending', { pending: [MAC.toUpperCase()] })],
  ['P17 the latest attempt is found in any array order', [job(MAC, 'success', 2), job(MAC, 'failure', 1)], [MAC], summary('passed')],
  ['P18 jobs outside the names are ignored', [job(MAC, 'success'), job('publish', 'failure')], [MAC], summary('passed')],
];

for (const [name, jobs, names, expected] of rows) {
  test(name, () => assert.deepEqual(summarizePostMergeCauses(Object.freeze([...jobs]), Object.freeze([...names])), expected));
}

test('P19 a job name with a trailing space does not match the name', () => {
  assert.deepEqual(summarizePostMergeCauses(Object.freeze([job(`${MAC} `, 'success')]), Object.freeze([MAC])),
    summary('pending', { pending: [MAC] }));
});

test('P20 a name with a leading space does not match the job', () => {
  assert.deepEqual(summarizePostMergeCauses(Object.freeze([job(MAC, 'success')]), Object.freeze([` ${MAC}`])),
    summary('pending', { pending: [` ${MAC}`] }));
});

test('P21 200,000 attempts of one name are summarised by their largest attempt', () => {
  const failures = Array.from({ length: 199_999 }, (_, index) => job(MAC, 'failure', index + 1));
  const jobs = Object.freeze([...failures.slice(0, 100_000), job(MAC, 'success', 200_000), ...failures.slice(100_000)]);
  assert.deepEqual(summarizePostMergeCauses(jobs, Object.freeze([MAC])), summary('passed'));
});
