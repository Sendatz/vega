import assert from 'node:assert/strict';
import test from 'node:test';
import { decideUnattended, type UnattendedInput, type UnattendedReason } from './unattended.js';

const good: UnattendedInput = {
  risk: { tier: 'low', decision: 'auto-merge', reasons: [] },
  verified: true,
  requiredFeatures: ['checkout', 'search'],
  coveredFeatures: ['checkout', 'search'],
  uncoveredPaths: [],
  allowedFeatures: ['checkout', 'search'],
  heldFeatures: [],
  candidateTreeSha: 'a'.repeat(40),
  samplePercent: 0,
};

test('accepts allowed features with verified evidence for each', () => {
  assert.deepEqual(decideUnattended(good), { eligible: true, reasons: [] });
});

test('accepts a sha256 tree id and a hold on an unselected feature', () => {
  const input = { ...good, candidateTreeSha: 'b'.repeat(64), heldFeatures: ['billing'] };
  assert.deepEqual(decideUnattended(input), { eligible: true, reasons: [] });
});

const denials: readonly (readonly [string, Partial<UnattendedInput>, readonly UnattendedReason[]])[] = [
  ['medium tier', { risk: { ...good.risk, tier: 'medium' } }, ['risk-not-low']],
  ['human review decision', { risk: { ...good.risk, decision: 'human-review' } }, ['risk-not-auto-merge']],
  ['block decision', { risk: { ...good.risk, decision: 'block' } }, ['risk-not-auto-merge']],
  ['unverified evidence', { verified: false }, ['evidence-unverified']],
  ['empty selection', { requiredFeatures: [] }, ['no-required-features']],
  ['blank required id', { requiredFeatures: ['checkout', ' '] }, ['blank-feature-id', 'feature-not-allowed', 'feature-uncovered']],
  ['blank covered id', { coveredFeatures: ['checkout', 'search', ''] }, ['blank-feature-id']],
  ['blank allowed id', { allowedFeatures: ['checkout', 'search', ''] }, ['blank-feature-id']],
  ['blank held id', { heldFeatures: [''] }, ['blank-feature-id']],
  ['duplicate required id', { requiredFeatures: ['checkout', 'search', 'search'] }, ['duplicate-feature-id']],
  ['duplicate covered id', { coveredFeatures: ['checkout', 'search', 'search'] }, ['duplicate-feature-id']],
  ['duplicate allowed id', { allowedFeatures: ['checkout', 'search', 'search'] }, ['duplicate-feature-id']],
  ['duplicate held id', { heldFeatures: ['billing', 'billing'] }, ['duplicate-feature-id']],
  ['feature not allowed', { allowedFeatures: ['checkout'] }, ['feature-not-allowed']],
  ['wildcard allowlist', { allowedFeatures: ['*'] }, ['feature-not-allowed']],
  ['held feature', { heldFeatures: ['search'] }, ['feature-held']],
  ['wildcard hold', { heldFeatures: ['*'] }, ['feature-held']],
  ['missing evidence', { coveredFeatures: ['checkout'] }, ['feature-uncovered']],
  ['uncovered path', { uncoveredPaths: ['src/private/secret.ts'] }, ['path-uncovered']],
  ['abbreviated tree id', { candidateTreeSha: 'abc1234' }, ['invalid-tree-sha']],
  ['non-hex tree id', { candidateTreeSha: 'g'.repeat(40) }, ['invalid-tree-sha']],
  ['tree id between lengths', { candidateTreeSha: 'a'.repeat(41) }, ['invalid-tree-sha']],
  ['negative percent', { samplePercent: -1 }, ['invalid-sample-percent']],
  ['percent above 100', { samplePercent: 101 }, ['invalid-sample-percent']],
  ['fractional percent', { samplePercent: 0.5 }, ['invalid-sample-percent']],
  ['NaN percent', { samplePercent: Number.NaN }, ['invalid-sample-percent']],
];

for (const [name, change, reasons] of denials) {
  test(`denies ${name}`, () => {
    assert.deepEqual(decideUnattended({ ...good, ...change }), { eligible: false, reasons });
  });
}

test('denies a literal wildcard selection even when it is listed', () => {
  const input = { ...good, requiredFeatures: ['*'], coveredFeatures: ['*'], allowedFeatures: ['*'] };
  assert.deepEqual(decideUnattended(input), { eligible: false, reasons: ['feature-not-allowed'] });
});

const reversed: Partial<UnattendedInput> = { requiredFeatures: ['search', 'checkout'] };
const sampling: readonly (readonly [string, Partial<UnattendedInput>, boolean])[] = [
  ['0 percent', { samplePercent: 0 }, true],
  ['100 percent', { samplePercent: 100 }, false],
  ['a percent equal to bucket 40', { samplePercent: 40 }, true],
  ['a percent just above bucket 40', { samplePercent: 41 }, false],
  ['reordered features at bucket 40', { ...reversed, samplePercent: 40 }, true],
  ['reordered features above bucket 40', { ...reversed, samplePercent: 41 }, false],
  ['another tree with bucket 6', { candidateTreeSha: 'b'.repeat(40), samplePercent: 7 }, false],
];

for (const [name, change, eligible] of sampling) {
  test(`samples at ${name}`, () => {
    const reasons: readonly UnattendedReason[] = eligible ? [] : ['sampled-for-review'];
    assert.deepEqual(decideUnattended({ ...good, ...change }), { eligible, reasons });
  });
}

test('does not sample a change that is already denied', () => {
  const input = { ...good, verified: false, samplePercent: 100 };
  assert.deepEqual(decideUnattended(input), { eligible: false, reasons: ['evidence-unverified'] });
});
