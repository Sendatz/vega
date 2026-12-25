import assert from 'node:assert/strict';
import test from 'node:test';
import { assessLandedResult, landedSummaryText } from './cli-landed-result.js';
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

function completed(name: string, conclusion: string | null, attempt = 1): PostMergeCheckRun {
  return { name, status: 'completed', conclusion, attempt };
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

test('keeps an ordinary cancellation unproven', () => {
  const result = assessLandedResult(input({ checks: [completed('build', 'cancelled')] }), [], features());
  assert.equal(result.verdict.status, 'pending');
  assert.deepEqual(result.ci, checks('not-proven', [], ['build']));
  assert.equal(result.exitCode, 2);
});

test('ignores partial checks when lookup has problems without exposing raw errors in summary', () => {
  const problem = 'private API token leaked in transport error';
  const result = assessLandedResult(input({ checks: [completed('build', 'failure')] }), [problem], features());
  assert.equal(result.verdict.status, 'pending');
  assert.match(result.verdict.summary, /lookup/i);
  assert.equal(result.verdict.summary.includes(problem), false);
  assert.deepEqual(result.problems, ['Check lookup incomplete (1 problem)']);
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

test('normalizes each check using the post-merge cause precedence', () => {
  const cases: readonly {
    readonly checks: readonly PostMergeCheckRun[];
    readonly expectedStatus: LandedChecks['status'];
    readonly exitCode: 0 | 1 | 2;
  }[] = [
    { checks: [completed('build', 'cancelled')], expectedStatus: 'not-proven', exitCode: 2 },
    { checks: [completed('build', 'neutral')], expectedStatus: 'not-proven', exitCode: 2 },
    { checks: [completed('build', 'startup_failure')], expectedStatus: 'not-proven', exitCode: 2 },
    { checks: [completed('build', 'action_required')], expectedStatus: 'not-proven', exitCode: 2 },
    { checks: [completed('build', 'failure'), completed('build', 'success', 2)], expectedStatus: 'passed', exitCode: 0 },
    { checks: [completed('build', 'failure'), completed('build', 'cancelled', 2)], expectedStatus: 'failed', exitCode: 1 },
    { checks: [completed('build', 'failure'), completed('build', 'success', 2), completed('build', 'cancelled', 2)], expectedStatus: 'failed', exitCode: 1 },
    { checks: [completed('build', 'success', 2), completed('build', 'failure')], expectedStatus: 'passed', exitCode: 0 },
    { checks: [completed('build', 'timed_out')], expectedStatus: 'failed', exitCode: 1 },
  ];
  for (const { checks: runs, expectedStatus, exitCode } of cases) {
    const result = assessLandedResult(input({ checks: runs, expectedChecks: ['build'] }), [], features());
    assert.equal(result.ci.status, expectedStatus, JSON.stringify(runs));
    assert.equal(result.exitCode, exitCode, JSON.stringify(runs));
  }
});

test('keeps CI and release allocation evidence in their own scopes', () => {
  const cases: readonly {
    readonly runs: readonly PostMergeCheckRun[];
    readonly releaseChecks: readonly string[];
    readonly ciStatus: LandedChecks['status'];
    readonly releaseStatus: LandedChecks['status'];
    readonly exitCode: 0 | 1 | 2;
  }[] = [
    {
      runs: [{ name: 'build', status: 'completed', conclusion: 'cancelled', stepCount: 0, allocationNotice: true }],
      releaseChecks: [], ciStatus: 'not-proven', releaseStatus: 'not-required', exitCode: 2,
    },
    {
      runs: [completed('build', 'success'), { name: 'publish', status: 'completed', conclusion: 'cancelled', stepCount: 0, allocationNotice: true }],
      releaseChecks: ['publish'], ciStatus: 'passed', releaseStatus: 'not-proven', exitCode: 2,
    },
    {
      runs: [{ name: 'build', status: 'completed', conclusion: 'cancelled', stepCount: 0, allocationNotice: true }, completed('publish', 'success')],
      releaseChecks: ['publish'], ciStatus: 'not-proven', releaseStatus: 'passed', exitCode: 2,
    },
    {
      runs: [{ name: 'build', status: 'completed', conclusion: 'cancelled', stepCount: 0, allocationNotice: true }, completed('publish', 'failure')],
      releaseChecks: ['publish'], ciStatus: 'not-proven', releaseStatus: 'failed', exitCode: 1,
    },
  ];
  for (const { runs, releaseChecks, ciStatus, releaseStatus, exitCode } of cases) {
    const result = assessLandedResult(input({ checks: runs, expectedChecks: ['build'], releaseChecks }), [], features());
    assert.equal(result.ci.status, ciStatus, JSON.stringify(runs));
    assert.equal(result.release.status, releaseStatus, JSON.stringify(runs));
    assert.equal(result.exitCode, exitCode, JSON.stringify(runs));
    assert.equal(result.ci.unprovenChecks.includes('publish'), false);
    assert.equal(result.release.unprovenChecks.includes('build'), false);
  }
});

test('keeps missing required checks unproven after cause normalization', () => {
  const result = assessLandedResult(input({ checks: [], expectedChecks: ['build'] }), [], features());
  assert.deepEqual(result.ci, checks('not-proven', [], ['build']));
  assert.equal(result.exitCode, 2);
});

test('reports a confirmed feature regression for investigation instead of healthy', () => {
  const regressions: readonly Partial<LandedRecheck>[] = [
    { status: 'regressed', regressed: ['search'] },
    { status: 'regressed' },
    { regressed: ['search'] },
  ];
  const watches = [
    input(),
    input({ checks: [completed('build', 'success'), completed('publish', 'success')], releaseChecks: ['publish'] }),
  ];
  for (const watch of watches) {
    for (const regression of regressions) {
      const result = assessLandedResult(watch, [], features({ ...regression, reasons: ['private driver output'] }));
      assert.equal(result.verdict.status, 'investigate-feature');
      assert.equal(result.verdict.summary, 'PR #12 on feature/example: feature regression confirmed, investigate the feature');
      assert.deepEqual(result.verdict.failedChecks, []);
      assert.deepEqual(result.verdict.causes.failed, []);
      assert.equal(result.verdict.revertCommand, undefined);
      assert.equal(result.verdict.revertBranch, undefined);
      assert.equal(result.healthy, false);
      assert.equal(result.exitCode, 1);
    }
  }
});

test('tells a regression with missing feature proof apart from missing proof alone', () => {
  const gaps: readonly Partial<LandedRecheck>[] = [{ unproven: ['checkout'] }, { unscoped: true }];
  for (const gap of gaps) {
    const mixed = assessLandedResult(input(), [], features({ ...gap, status: 'regressed', regressed: ['search'] }));
    assert.equal(mixed.verdict.status, 'investigate-feature');
    assert.match(mixed.verdict.summary, /feature regression confirmed, investigate the feature\. Some feature proof is also missing\.$/);
    assert.equal(mixed.exitCode, 1);

    const missing = assessLandedResult(input(), [], features({ ...gap, status: 'not-proven' }));
    assert.equal(missing.verdict.status, 'pending');
    assert.doesNotMatch(missing.verdict.summary, /regression|all checks passed/);
    assert.equal(missing.exitCode, 2);
  }
});

test('keeps CI and release diagnoses ahead of a feature regression', () => {
  const regression = features({ status: 'regressed', regressed: ['search'] });
  const build = completed('build', 'success');
  const cases: readonly {
    readonly watch: PostMergeWatchInput;
    readonly problems?: readonly string[];
    readonly status: string;
  }[] = [
    { watch: input({ checks: [completed('build', 'failure')] }), status: 'revert-recommended' },
    { watch: input({ checks: [build, completed('publish', 'failure')], releaseChecks: ['publish'] }), status: 'investigate-release' },
    { watch: input({ checks: [build, running('publish')], releaseChecks: ['publish'] }), status: 'pending' },
    { watch: input({ checks: [build, completed('publish', 'skipped')], releaseChecks: ['publish'] }), status: 'pending' },
    { watch: input({ checks: [build, completed('docs', 'skipped')] }), status: 'pending' },
    { watch: input(), problems: ['lookup failed'], status: 'pending' },
  ];
  for (const { watch, problems = [], status } of cases) {
    const result = assessLandedResult(watch, problems, regression);
    assert.equal(result.verdict.status, status, JSON.stringify(watch.checks));
    assert.doesNotMatch(result.verdict.summary, /all checks passed/);
    assert.equal(result.healthy, false);
    assert.equal(result.exitCode, 1);
  }
});

const mismatch = 'mismatch: Observed JSON does not match the expected value.';
const missingObservation = 'missing: The observation is missing.';

test('prints each recheck detail unchanged on its own line after the verdict', () => {
  const cases: readonly {
    readonly reasons: readonly string[];
    readonly problems: readonly string[];
    readonly details: readonly string[];
  }[] = [
    { reasons: [mismatch], problems: [], details: [mismatch] },
    { reasons: [mismatch, missingObservation], problems: [], details: [mismatch, missingObservation] },
    { reasons: [], problems: ['private transport error'], details: ['Check lookup incomplete (1 problem)'] },
    { reasons: [missingObservation], problems: ['one', 'two'], details: [missingObservation, 'Check lookup incomplete (2 problems)'] },
    { reasons: [], problems: [], details: [] },
  ];
  for (const { reasons, problems, details } of cases) {
    const result = assessLandedResult(input(), problems, features({ reasons }));
    assert.deepEqual(landedSummaryText(result, false).split('\n'), [result.verdict.summary, ...details]);
  }
});

test('starts hold text on a new line only when recheck details precede it', () => {
  const detailed = assessLandedResult(input(), [], features({ reasons: [mismatch] }));
  assert.equal(landedSummaryText(detailed, true), `${detailed.verdict.summary}\n${mismatch}\n`);

  const plain = assessLandedResult(input(), [], features());
  assert.equal(landedSummaryText(plain, true), plain.verdict.summary);
});
