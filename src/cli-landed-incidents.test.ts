import assert from 'node:assert/strict';
import test from 'node:test';
import { computeConfigHash } from './core/trust.js';
import { landedIncidents } from './cli-landed-incidents.js';
import type { Landing } from './cli-post-merge.js';
import type { LandedChecks, LandedFeatureScope } from './core/post-merge-watch.js';
import type { LandedRecheck } from './runners/post-merge-recheck.js';

const revision = 'a'.repeat(40);
const digest = 'b'.repeat(64);
const passed: LandedChecks = { status: 'passed', failedChecks: [], unprovenChecks: [] };
const featureScope: LandedFeatureScope = {
  status: 'passed', selected: ['alpha', 'beta'], regressed: [], unproven: [], unscoped: false,
};
const success: Landing = { kind: 'merged', mergeCommitSha: revision, branch: 'main', changedFiles: 1 };

function evidence(overrides: Partial<LandedRecheck> = {}): { ci: LandedChecks; release: LandedChecks; features: LandedRecheck } {
  return { ci: passed, release: { ...passed, status: 'not-required' }, features: { ...featureScope, reasons: [], policyDigest: digest, ...overrides } };
}

test('returns deterministic incidents for a successful known merge', () => {
  const input = evidence();
  assert.deepEqual(landedIncidents(12, success, input), []);
  assert.deepEqual(landedIncidents(12, success, input), []);
});

test('returns no incidents for open or closed unmerged pull requests', () => {
  assert.deepEqual(landedIncidents(12, { kind: 'open', state: 'OPEN' }), []);
  assert.deepEqual(landedIncidents(12, { kind: 'open', state: 'CLOSED' }), []);
});

test('gives each unknown pull request a distinct unresolved identity', () => {
  const first = landedIncidents(12, { kind: 'unknown', reason: 'unavailable' });
  const second = landedIncidents(13, { kind: 'unknown', reason: 'unavailable' });
  assert.deepEqual(first, [{
    featureId: '*', revision: '0'.repeat(40), reason: 'missing-proof',
    policyDigest: computeConfigHash({ unresolvedPolicyAt: '0'.repeat(40), prNumber: 12 }),
  }]);
  assert.notDeepEqual(first, second);
});

test('uses the known revision when branch or assessment is unavailable', () => {
  assert.deepEqual(landedIncidents(12, { ...success, branch: undefined }), [{
    featureId: '*', revision, reason: 'missing-proof',
    policyDigest: computeConfigHash({ unresolvedPolicyAt: revision }),
  }]);
  assert.deepEqual(landedIncidents(12, success), [{
    featureId: '*', revision, reason: 'missing-proof',
    policyDigest: computeConfigHash({ unresolvedPolicyAt: revision }),
  }]);
});

test('preserves planned hold reasons and keeps wildcard distinct from release', () => {
  const input = evidence({
    status: 'regressed', regressed: ['beta'], unscoped: true,
  });
  const ci: LandedChecks = { status: 'failed', failedChecks: ['build'], unprovenChecks: [] };
  const release: LandedChecks = { status: 'failed', failedChecks: ['publish'], unprovenChecks: [] };
  assert.deepEqual(landedIncidents(12, success, { ci, release, features: input.features }), [
    { featureId: 'beta', revision, reason: 'feature', policyDigest: digest },
    { featureId: '*', revision, reason: 'ci', policyDigest: digest },
    { featureId: '@release', revision, reason: 'release', policyDigest: digest },
  ]);
});

test('records missing CI proof and release proof independently', () => {
  const ci: LandedChecks = { status: 'not-proven', failedChecks: [], unprovenChecks: ['build'] };
  const release: LandedChecks = { status: 'not-proven', failedChecks: [], unprovenChecks: ['publish'] };
  const incidents = landedIncidents(12, success, { ci, release, features: evidence().features });
  assert.deepEqual(incidents.map(({ featureId, reason }) => [featureId, reason]), [
    ['alpha', 'missing-proof'], ['beta', 'missing-proof'], ['@release', 'missing-proof'],
  ]);
});

test('uses a fallback digest for an unscoped runner failure independent of CI', () => {
  const features: LandedRecheck = {
    status: 'not-proven', selected: [], regressed: [], unproven: [], unscoped: true, reasons: ['runner unavailable'],
  };
  const ci: LandedChecks = { status: 'passed', failedChecks: [], unprovenChecks: [] };
  const release: LandedChecks = { status: 'failed', failedChecks: ['publish'], unprovenChecks: [] };
  assert.deepEqual(landedIncidents(12, success, { ci, release, features }), [
    { featureId: '*', revision, reason: 'missing-proof', policyDigest: computeConfigHash({ unresolvedPolicyAt: revision }) },
    { featureId: '@release', revision, reason: 'release', policyDigest: computeConfigHash({ unresolvedPolicyAt: revision }) },
  ]);
  const unprovenCi: LandedChecks = { status: 'not-proven', failedChecks: [], unprovenChecks: ['build'] };
  assert.deepEqual(landedIncidents(12, success, { ci: unprovenCi, release, features }), [
    { featureId: '*', revision, reason: 'missing-proof', policyDigest: computeConfigHash({ unresolvedPolicyAt: revision }) },
    { featureId: '@release', revision, reason: 'release', policyDigest: computeConfigHash({ unresolvedPolicyAt: revision }) },
  ]);
});

test('rejects a missing policy digest for passed, scoped, or attributed feature evidence', () => {
  const features: LandedRecheck = { ...featureScope, status: 'regressed', regressed: ['alpha'], reasons: [] };
  const failed: LandedChecks = { status: 'failed', failedChecks: ['build'], unprovenChecks: [] };
  assert.throws(() => landedIncidents(12, success, {
    ci: failed, release: { ...passed, status: 'not-required' }, features,
  }), /policy digest/i);
  const inheritedPassed: LandedRecheck = { ...features, status: 'passed', regressed: [], selected: [], unscoped: true };
  assert.throws(() => landedIncidents(12, success, {
    ci: failed, release: { ...passed, status: 'not-required' }, features: inheritedPassed,
  }), /policy digest/i);
});

test('rejects malformed merge revisions and policy digests', () => {
  for (const mergeCommitSha of ['A'.repeat(40), '0'.repeat(40), 'a'.repeat(39), 'c'.repeat(41)]) {
    assert.throws(() => landedIncidents(12, { ...success, mergeCommitSha }, evidence()), /revision|SHA/i);
  }
  for (const policyDigest of ['A'.repeat(64), '0'.repeat(64), 'd'.repeat(63)]) {
    assert.throws(() => landedIncidents(12, success, evidence({ policyDigest })), /policy digest/i);
  }
  assert.throws(() => landedIncidents(
    12, { ...success, mergeCommitSha: [revision] } as unknown as Landing, evidence(),
  ), /revision|SHA/i);
  assert.throws(() => landedIncidents(
    12, success, evidence({ policyDigest: [digest] as unknown as string }),
  ), /policy digest/i);
});

test('uses the requested PR number and merge revision in stable identities', () => {
  const newer: Landing = { ...success, mergeCommitSha: 'c'.repeat(40) };
  const failed: LandedChecks = { status: 'failed', failedChecks: ['build'], unprovenChecks: [] };
  const first = landedIncidents(12, success, { ci: failed, release: { ...passed, status: 'not-required' }, features: evidence().features });
  const second = landedIncidents(12, newer, { ci: failed, release: { ...passed, status: 'not-required' }, features: evidence().features });
  assert.notDeepEqual(first, second);
  assert.equal(second[0]?.revision, 'c'.repeat(40));
  assert.throws(() => landedIncidents(0, success), /prNumber/i);
  assert.throws(() => landedIncidents(Number.MAX_SAFE_INTEGER + 1, success), /prNumber/i);
});

test('does not mutate landing or assessment evidence', () => {
  const landing = structuredClone(success);
  const input = evidence({ status: 'regressed', regressed: ['beta'] });
  const before = structuredClone(input);
  const ci: LandedChecks = { status: 'failed', failedChecks: ['build'], unprovenChecks: [] };
  const release: LandedChecks = { ...passed, status: 'not-required' };
  landedIncidents(12, landing, { ci, release, features: input.features });
  assert.deepEqual(landing, success);
  assert.deepEqual(input, before);
});
