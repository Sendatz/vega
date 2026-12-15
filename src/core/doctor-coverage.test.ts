import assert from 'node:assert/strict';
import test from 'node:test';
import type { PackOrigin } from '../types.js';
import { diagnoseFeatureCoverage } from './doctor-coverage.js';
import type { FeaturePlanOptions } from './feature-plan.js';

type Entry = FeaturePlanOptions['featureMap'][number];
type Driver = FeaturePlanOptions['drivers'][number];

const trusted: PackOrigin = { packId: 'trusted', scope: 'repo' };
const untrusted: PackOrigin = { packId: 'untrusted', scope: 'repo' };
const driver: Driver = {
  id: 'cli', kind: 'cli', exercise: 'run smoke', origin: trusted,
  envTemplate: { SVEGA_EXPECTED_JSON: '{"ready":true}' },
};
const entry: Entry = {
  id: 'app', coveredFiles: ['src/app'], driverId: 'cli', scenario: 'app opens', origin: trusted,
};

function options(overrides: Partial<FeaturePlanOptions> = {}): FeaturePlanOptions {
  return {
    featureMap: [entry], drivers: [driver], isTrusted: (origin) => origin.packId === 'trusted', bug: false, ...overrides,
  };
}

test('reports only changed paths that lack feature evidence', () => {
  const result = diagnoseFeatureCoverage(['src/app/view.ts', 'src/other.ts'], options());
  assert.deepEqual(result.map(({ path }) => path), ['src/other.ts']);
});

test('matches directory prefixes only at path boundaries', () => {
  assert.deepEqual(diagnoseFeatureCoverage(['src/application.ts'], options()), [
    { path: 'src/application.ts', reason: 'No mapped feature covers this changed path.' },
  ]);
});

test('reports invalid traversal paths without normalizing them away', () => {
  assert.deepEqual(diagnoseFeatureCoverage(['src/../secret.ts'], options()), [
    { path: 'src/../secret.ts', reason: 'Changed path is not a valid repository-relative path.' },
  ]);
});

test('reports missing, ambiguous, and untrusted drivers as feature gaps', () => {
  const cases: readonly (readonly [readonly Driver[], (origin: PackOrigin) => boolean])[] = [
    [[], () => true],
    [[driver, driver], () => true],
    [[{ ...driver, origin: untrusted }], (origin) => origin.packId === 'trusted'],
  ];
  for (const [drivers, isTrusted] of cases) {
    assert.equal(diagnoseFeatureCoverage(['src/app/view.ts'], options({ drivers, isTrusted })).length, 1);
  }
});

test('reports untrusted feature packs as gaps', () => {
  assert.equal(diagnoseFeatureCoverage(['src/app/view.ts'], options({
    featureMap: [{ ...entry, origin: untrusted }],
  })).length, 1);
});

test('does not include plan contents or commands in findings', () => {
  const privateDriver: Driver = {
    ...driver, exercise: 'token-value', envTemplate: { SVEGA_EXPECTED_JSON: '"expected-value"' },
  };
  const result = diagnoseFeatureCoverage(['src/app/view.ts'], options({
    drivers: [privateDriver], bug: true,
  }));
  assert.equal(result.length, 1);
  assert.doesNotMatch(result[0]?.reason ?? '', /token-value|expected-value/);
});

test('reports duplicate feature identifiers on affected paths', () => {
  const duplicate = { ...entry, coveredFiles: ['src/other'] };
  assert.deepEqual(diagnoseFeatureCoverage(['src/app/view.ts'], options({ featureMap: [entry, duplicate] })), [
    { path: 'src/app/view.ts', featureId: 'app', reason: 'Feature identifier is duplicated.' },
  ]);
});

test('reports one finding for overlapping entries with the same feature identifier', () => {
  const overlap = { ...entry, coveredFiles: ['src/app/view.ts'] };
  const invalid = { ...driver, exercise: ' ' };
  assert.deepEqual(diagnoseFeatureCoverage(['src/app/view.ts'], options({
    featureMap: [entry, overlap], drivers: [invalid],
  })), [
    { path: 'src/app/view.ts', featureId: 'app', reason: 'Feature identifier is duplicated.' },
  ]);
});

test('keeps separate gaps in first mapped order when duplicate ids are non-adjacent', () => {
  const first: Entry = { ...entry, id: 'duplicate', coveredFiles: ['src/app'], scenario: ' ' };
  const middle: Entry = { ...entry, id: 'middle', coveredFiles: ['src/app'], scenario: ' ' };
  const last: Entry = { ...entry, id: 'duplicate', coveredFiles: ['src/app'], scenario: ' ' };
  assert.deepEqual(diagnoseFeatureCoverage(['src/app/view.ts'], options({
    featureMap: [first, middle, last],
  })), [
    { path: 'src/app/view.ts', featureId: 'duplicate', reason: 'Feature identifier is duplicated.' },
    { path: 'src/app/view.ts', featureId: 'middle', reason: 'Feature has no named scenario.' },
  ]);
});

test('detects a duplicate id elsewhere when only one duplicate entry matches', () => {
  const duplicate = { ...entry, coveredFiles: ['src/unrelated'] };
  assert.deepEqual(diagnoseFeatureCoverage(['src/app/view.ts'], options({ featureMap: [entry, duplicate] })), [
    { path: 'src/app/view.ts', featureId: 'app', reason: 'Feature identifier is duplicated.' },
  ]);
});

test('requires bug before observation only for bug changes', () => {
  const bugOptions = options({ bug: true });
  assert.equal(diagnoseFeatureCoverage(['src/app/view.ts'], bugOptions).length, 1);
  assert.deepEqual(diagnoseFeatureCoverage(['src/app/view.ts'], options()), []);
});

test('requires a named scenario and a nonblank exercise', () => {
  const unnamed: Entry = { id: 'app', coveredFiles: ['src/app'], driverId: 'cli', origin: trusted };
  const blank: Entry = { ...entry, scenario: '  ' };
  for (const candidate of [unnamed, blank]) {
    assert.equal(diagnoseFeatureCoverage(['src/app/view.ts'], options({ featureMap: [candidate] })).length, 1);
  }
  assert.equal(diagnoseFeatureCoverage(['src/app/view.ts'], options({
    drivers: [{ ...driver, exercise: ' ' }],
  })).length, 1);
});

test('returns no findings for covered paths and ignores unrelated features', () => {
  const unrelated: Entry = { ...entry, id: 'other', coveredFiles: ['docs'], driverId: 'missing' };
  assert.deepEqual(diagnoseFeatureCoverage(['src/app/view.ts'], options({ featureMap: [entry, unrelated] })), []);
});

test('deduplicates normalized changed paths while preserving first-seen order', () => {
  const result = diagnoseFeatureCoverage(['./src/other.ts', 'src/app/view.ts', 'src/other.ts'], options());
  assert.deepEqual(result.map(({ path }) => path), ['src/other.ts']);
});
