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
