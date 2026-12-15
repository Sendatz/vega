import assert from 'node:assert/strict';
import test from 'node:test';
import { assessLandedResult } from './cli-landed-result.js';
import type { LandedChecks, PostMergeCheckRun, PostMergeWatchInput } from './core/post-merge-watch.js';
import type { LandedRecheck } from './runners/post-merge-recheck.js';

const mergeCommitSha = 'a'.repeat(40);

function input(overrides: Partial<PostMergeWatchInput> = {}): PostMergeWatchInput {
  return {
    mergeCommitSha, prNumber: 12, branch: 'feature/example',
    checks: [completed('build', 'success')],
    ...overrides,
  };
}

function completed(name: string, conclusion: string | null): PostMergeCheckRun {
  return { name, status: 'completed', conclusion };
}

function running(name: string, status: 'queued' | 'in_progress' = 'in_progress'): PostMergeCheckRun {
  return { name, status, conclusion: null };
}

function features(overrides: Partial<LandedRecheck> = {}): LandedRecheck {
  return { status: 'passed', reasons: [], selected: ['search'], regressed: [], unproven: [], unscoped: false, ...overrides };
}

function checks(status: LandedChecks['status'], failedChecks: readonly string[] = [], unprovenChecks: readonly string[] = []): LandedChecks {
  return { status, failedChecks, unprovenChecks };
}

test('passes only when watch, CI, release, and feature evidence all prove healthy', () => {
  const result = assessLandedResult(input(), [], features());
  assert.equal(result.verdict.status, 'healthy');
  assert.deepEqual(result.ci, checks('passed'));
  assert.deepEqual(result.release, checks('not-required'));
  assert.equal(result.healthy, true);
  assert.equal(result.exitCode, 0);
});

test('keeps an empty check set pending with exit code 2', () => {
  const result = assessLandedResult(input({ checks: [] }), [], features());
  assert.equal(result.verdict.status, 'pending');
  assert.deepEqual(result.ci, checks('not-proven'));
  assert.equal(result.healthy, false);
  assert.equal(result.exitCode, 2);
});

test('keeps skipped CI evidence pending even when optional watch checks allow health', () => {
  const result = assessLandedResult(input({ checks: [completed('docs', 'skipped')] }), [], features());
  assert.equal(result.verdict.status, 'pending');
  assert.deepEqual(result.ci, checks('not-proven', [], ['docs']));
  assert.equal(result.exitCode, 2);
});

test('treats absent release checks as not required', () => {
  const result = assessLandedResult(input(), [], features());
  assert.equal(result.release.status, 'not-required');
  assert.equal(result.exitCode, 0);
});

test('keeps pending release evidence pending', () => {
  const result = assessLandedResult(input({ checks: [completed('build', 'success'), completed('publish', 'skipped')], releaseChecks: ['publish'] }), [], features());
  assert.equal(result.verdict.status, 'pending');
  assert.deepEqual(result.release, checks('not-proven', [], ['publish']));
  assert.equal(result.exitCode, 2);
});

test('preserves a failed release verdict and recommendations', () => {
  const result = assessLandedResult(input({
    checks: [completed('build', 'success'), completed('publish', 'failure')], releaseChecks: ['publish'],
  }), [], features());
  assert.equal(result.verdict.status, 'investigate-release');
  assert.deepEqual(result.release, checks('failed', ['publish']));
  assert.equal(result.healthy, false);
  assert.equal(result.exitCode, 1);
});

test('does not turn an unallocated runner cancellation into a proven failure', () => {
  const result = assessLandedResult(input({
    checks: [{ name: 'build', status: 'completed', conclusion: 'cancelled', stepCount: 0, allocationNotice: true }],
  }), [], features());
  assert.equal(result.verdict.status, 'pending');
  assert.deepEqual(result.ci, checks('not-proven', [], ['build']));
  assert.equal(result.exitCode, 2);
});

test('preserves an actual cancellation as a failure', () => {
  const result = assessLandedResult(input({ checks: [completed('build', 'cancelled')] }), [], features());
  assert.equal(result.verdict.status, 'pending');
  assert.deepEqual(result.ci, checks('failed', ['build']));
  assert.equal(result.exitCode, 1);
});

test('ignores partial checks when lookup has problems without exposing raw errors in summary', () => {
  const problem = 'private API token leaked in transport error';
  const result = assessLandedResult(input({ checks: [completed('build', 'failure')] }), [problem], features());
  assert.equal(result.verdict.status, 'pending');
  assert.match(result.verdict.summary, /lookup/i);
  assert.equal(result.verdict.summary.includes(problem), false);
  assert.equal(result.problems[0], problem);
  assert.deepEqual(result.ci, checks('not-proven'));
  assert.equal(result.exitCode, 2);
});

test('keeps observed feature regression failing alongside incomplete evidence', () => {
  const result = assessLandedResult(input({ checks: [running('build')] }), [], features({
    status: 'regressed', regressed: ['search'], reasons: ['observed regression'],
  }));
  assert.equal(result.verdict.status, 'pending');
  assert.deepEqual(result.ci, checks('not-proven', [], ['build']));
  assert.equal(result.exitCode, 1);
});

test('downgrades a healthy watch with unproven feature evidence', () => {
  const result = assessLandedResult(input(), [], features({ status: 'not-proven', unproven: ['search'] }));
  assert.equal(result.verdict.status, 'pending');
  assert.match(result.verdict.summary, /feature/i);
  assert.equal(result.exitCode, 2);
});

test('treats unscoped feature paths as incomplete', () => {
  const result = assessLandedResult(input(), [], features({ unscoped: true }));
  assert.equal(result.verdict.status, 'pending');
  assert.equal(result.exitCode, 2);
});

test('does not erase a CI failure when other evidence is incomplete', () => {
  const result = assessLandedResult(input({ checks: [completed('build', 'failure'), running('test')] }), [], features({
    status: 'not-proven', unproven: ['search'],
  }));
  assert.equal(result.verdict.status, 'revert-recommended');
  assert.deepEqual(result.ci, checks('failed', ['build'], ['test']));
  assert.equal(result.exitCode, 1);
});
