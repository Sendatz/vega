import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assessLandedChecks, planLandedHolds,
  type LandedChecks, type LandedFeatureScope, type LandedHold, type PostMergeCheckRun,
} from './post-merge-watch.js';

function completed(name: string, conclusion: string | null): PostMergeCheckRun {
  return { name, status: 'completed', conclusion };
}

function scope(overrides: Partial<LandedFeatureScope> = {}): LandedFeatureScope {
  return { status: 'passed', selected: ['a', 'b'], regressed: [], unproven: [], unscoped: false, ...overrides };
}

function hold(featureId: string, reason: LandedHold['reason']): LandedHold {
  return { featureId, reason };
}

const passed: LandedChecks = { status: 'passed', failedChecks: [], unprovenChecks: [] };
const failed: LandedChecks = { status: 'failed', failedChecks: ['build'], unprovenChecks: [] };
const notProven: LandedChecks = { status: 'not-proven', failedChecks: [], unprovenChecks: ['build'] };
const notRequired: LandedChecks = { status: 'not-required', failedChecks: [], unprovenChecks: [] };

test('plans no holds for healthy landed CI and features', () => {
  const { ci, release } = assessLandedChecks({ checks: [completed('build', 'success')] });
  assert.deepEqual(planLandedHolds(ci, release, scope()), []);
});

test('prefers a feature regression over failed CI on the same feature', () => {
  assert.deepEqual(
    planLandedHolds(failed, notRequired, scope({ status: 'regressed', regressed: ['b'] })),
    [hold('a', 'ci'), hold('b', 'feature')],
  );
});

test('holds only the regressed selected feature when CI passed', () => {
  assert.deepEqual(
    planLandedHolds(passed, notRequired, scope({ status: 'regressed', regressed: ['b', 'other'] })),
    [hold('b', 'feature')],
  );
});

test('scopes failed or missing CI proof to the selected features', () => {
  const failing = assessLandedChecks({ checks: [completed('build', 'failure')] });
  assert.deepEqual(planLandedHolds(failing.ci, failing.release, scope()), [hold('a', 'ci'), hold('b', 'ci')]);
  const missing = assessLandedChecks({ checks: [] });
  assert.deepEqual(
    planLandedHolds(missing.ci, missing.release, scope()),
    [hold('a', 'missing-proof'), hold('b', 'missing-proof')],
  );
});

test('holds only the selected features that lack their own proof', () => {
  assert.deepEqual(
    planLandedHolds(passed, notRequired, scope({ status: 'not-proven', unproven: ['b', 'other'] })),
    [hold('b', 'missing-proof')],
  );
});

test('adds a wildcard hold for unscoped changes', () => {
  assert.deepEqual(planLandedHolds(passed, notRequired, scope({ unscoped: true })), [hold('*', 'missing-proof')]);
  assert.deepEqual(planLandedHolds(failed, notRequired, scope({ unscoped: true })), [hold('*', 'ci')]);
  assert.deepEqual(
    planLandedHolds(failed, notRequired, scope({ unscoped: true, status: 'regressed', regressed: ['a'] })),
    [hold('a', 'feature'), hold('*', 'ci')],
  );
});

test('adds a wildcard hold when a problem cannot be attributed to any selected feature', () => {
  assert.deepEqual(planLandedHolds(failed, notRequired, scope({ selected: [] })), [hold('*', 'ci')]);
  assert.deepEqual(planLandedHolds(notProven, notRequired, scope({ selected: [] })), [hold('*', 'missing-proof')]);
  assert.deepEqual(planLandedHolds(passed, notRequired, scope({ status: 'not-proven' })), [hold('*', 'missing-proof')]);
  assert.deepEqual(planLandedHolds(passed, notRequired, scope({ status: 'regressed' })), [hold('*', 'missing-proof')]);
});

test('holds @release for a failed or unproven release only', () => {
  const releaseChecks = ['publish'];
  const failing = assessLandedChecks({
    checks: [completed('build', 'success'), completed('publish', 'failure')], releaseChecks,
  });
  assert.deepEqual(planLandedHolds(failing.ci, failing.release, scope()), [hold('@release', 'release')]);
  const missing = assessLandedChecks({ checks: [completed('build', 'success')], releaseChecks });
  assert.deepEqual(planLandedHolds(missing.ci, missing.release, scope()), [hold('@release', 'missing-proof')]);
  assert.deepEqual(planLandedHolds(passed, notRequired, scope()), []);
  assert.deepEqual(planLandedHolds(passed, passed, scope()), []);
});

test('keeps selection order, coalesces repeats and matches names exactly', () => {
  const features = scope({
    status: 'regressed',
    selected: ['z', 'A', 'a ', 'z', 'a', 'A'],
    regressed: ['a', 'a', 'z'],
    unproven: ['A', 'A'],
  });
  const before = structuredClone(features);
  const expected = [hold('z', 'feature'), hold('A', 'missing-proof'), hold('a', 'feature'), hold('@release', 'release')];
  assert.deepEqual(planLandedHolds(passed, failed, features), expected);
  assert.deepEqual(planLandedHolds(passed, failed, features), expected);
  assert.deepEqual(features, before);
});
