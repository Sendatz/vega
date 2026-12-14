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

const holey = (): string[] => {
  const ids = new Array<string>(3);
  ids[0] = 'checkout';
  ids[2] = 'search';
  return ids;
};

const unlistedHole: readonly UnattendedReason[] = ['blank-feature-id', 'feature-not-allowed', 'feature-uncovered'];
const malformed: readonly (readonly [string, Record<string, unknown>, readonly UnattendedReason[]])[] = [
  ['a sole hole with nothing covered or allowed', { requiredFeatures: new Array(1), coveredFeatures: [], allowedFeatures: [] }, unlistedHole],
  ['a hole among required ids', { requiredFeatures: holey() }, unlistedHole],
  ['a hole among covered ids', { coveredFeatures: holey() }, ['blank-feature-id']],
  ['a hole among allowed ids', { allowedFeatures: holey() }, ['blank-feature-id']],
  ['a hole among held ids', { heldFeatures: holey() }, ['blank-feature-id', 'feature-held']],
  ['holes in all four lists', { requiredFeatures: holey(), coveredFeatures: holey(), allowedFeatures: holey(), heldFeatures: holey() }, ['blank-feature-id', 'feature-held']],
  ['a padded required id', { requiredFeatures: ['checkout', ' search'] }, unlistedHole],
  ['a padded covered id', { coveredFeatures: ['checkout', 'search', 'api '] }, ['blank-feature-id']],
  ['a padded allowed id', { allowedFeatures: ['checkout', 'search', '\tapi'] }, ['blank-feature-id']],
  ['a padded held id', { heldFeatures: ['billing\n'] }, ['blank-feature-id']],
  ['a non-string id', { heldFeatures: [1] }, ['blank-feature-id']],
  ['a string as required ids', { requiredFeatures: 'checkout' }, unlistedHole],
  ['a string as covered ids', { coveredFeatures: 'checkout search' }, ['blank-feature-id', 'feature-uncovered']],
  ['a string as allowed ids', { allowedFeatures: 'checkout search' }, ['blank-feature-id', 'feature-not-allowed']],
  ['a string as held ids', { heldFeatures: '' }, ['blank-feature-id']],
  ['an empty string as uncovered paths', { uncoveredPaths: '' }, ['path-uncovered']],
  ['a string as verification', { verified: 'false' }, ['evidence-unverified']],
  ['a truthy number as verification', { verified: 1 }, ['evidence-unverified']],
];

for (const [name, change, reasons] of malformed) {
  test(`denies ${name}`, () => {
    assert.deepEqual(decideUnattended(Object.assign({ ...good }, change)), { eligible: false, reasons });
  });
}

const badTreeIds: readonly (readonly [string, unknown])[] = [
  ['null sha1 tree id', '0'.repeat(40)],
  ['null sha256 tree id', '0'.repeat(64)],
  ['tree id wrapped in a list', ['a'.repeat(40)]],
  ['tree id with a string conversion', { toString: () => 'a'.repeat(40) }],
  ['numeric tree id', 1],
  ['missing tree id', undefined],
  ['tree id with a trailing newline', `${'a'.repeat(40)}\n`],
  ['padded tree id', ` ${'a'.repeat(40)}`],
];

for (const [name, candidateTreeSha] of badTreeIds) {
  test(`denies ${name}`, () => {
    const input = Object.assign({ ...good }, { candidateTreeSha });
    assert.deepEqual(decideUnattended(input), { eligible: false, reasons: ['invalid-tree-sha'] });
  });
}

const mixedCase: readonly (readonly [string, string])[] = [
  ['uppercase', 'A'.repeat(40)],
  ['mixed-case', 'aA'.repeat(20)],
];

for (const [name, candidateTreeSha] of mixedCase) {
  test(`samples a tree id in ${name} like its lowercase form`, () => {
    const input = { ...good, candidateTreeSha };
    assert.deepEqual(decideUnattended({ ...input, samplePercent: 40 }), { eligible: true, reasons: [] });
    assert.deepEqual(decideUnattended({ ...input, samplePercent: 41 }), { eligible: false, reasons: ['sampled-for-review'] });
  });
}

const spellings: readonly string[] = [
  '520432ae8af42b688c5fadddec766d47b23e2323',
  '520432AE8AF42B688C5FADDDEC766D47B23E2323',
  '520432aE8Af42B688C5FaDdDeC766D47b23E2323',
];
const canonicalThreshold: readonly (readonly [number, boolean])[] = [
  [48, true],
  [53, true],
  [54, false],
];

for (const [samplePercent, eligible] of canonicalThreshold) {
  test(`samples every spelling of one tree at its canonical bucket, percent ${samplePercent}`, () => {
    const features = ['docs'];
    const input = { ...good, requiredFeatures: features, coveredFeatures: features, allowedFeatures: features, samplePercent };
    assert.deepEqual(
      spellings.map((candidateTreeSha) => decideUnattended({ ...input, candidateTreeSha }).eligible),
      spellings.map(() => eligible),
    );
  });
}

const releaseHolds: readonly (readonly [string, readonly string[], readonly UnattendedReason[]])[] = [
  ['a release hold that no selection names', ['@release'], ['release-held']],
  ['a release hold beside an unrelated feature hold', ['billing', '@release'], ['release-held']],
  ['a release hold beside a selected feature hold', ['@release', 'search'], ['feature-held', 'release-held']],
  ['a release hold beside holds on every selected feature', ['checkout', '@release', 'search'], ['feature-held', 'release-held']],
  ['a release hold beside a wildcard hold', ['@release', '*'], ['feature-held', 'release-held']],
];

for (const [name, heldFeatures, reasons] of releaseHolds) {
  test(`denies ${name}`, () => {
    assert.deepEqual(decideUnattended({ ...good, heldFeatures }), { eligible: false, reasons });
  });
}

test('accepts a hold whose id only starts like the release hold', () => {
  const input = { ...good, heldFeatures: ['@release-candidate'] };
  assert.deepEqual(decideUnattended(input), { eligible: true, reasons: [] });
});
