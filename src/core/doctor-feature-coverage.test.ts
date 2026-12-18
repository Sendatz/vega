import assert from 'node:assert/strict';
import test from 'node:test';
import type { DoctorCheck, PackOrigin } from '../types.js';
import { featureCoverageCheck, formatDoctorReportText } from './doctor.js';
import type { DoctorReport } from './doctor.js';
import type { FeaturePlanOptions } from './feature-plan.js';

type Entry = FeaturePlanOptions['featureMap'][number];
type Driver = FeaturePlanOptions['drivers'][number];

const trusted: PackOrigin = { packId: 'trusted', scope: 'repo' };
const driver: Driver = {
  id: 'smoke', kind: 'cli', exercise: 'run smoke', origin: trusted,
  envTemplate: { SVEGA_EXPECTED_JSON: '{"ready":true}' },
};
const entry: Entry = {
  id: 'app', coveredFiles: ['src/app'], driverId: 'smoke', scenario: 'app opens', origin: trusted,
};

function options(overrides: Partial<FeaturePlanOptions> = {}): FeaturePlanOptions {
  return {
    featureMap: [entry], drivers: [driver], isTrusted: (origin) => origin.packId === 'trusted', bug: false, ...overrides,
  };
}

test('does not create a check when there are no changed paths', () => {
  assert.equal(featureCoverageCheck([], options()), undefined);
});

test('warns for uncovered paths while preserving covered paths as clean', () => {
  const check = featureCoverageCheck(['src/app/view.ts', 'src/missing.ts'], options());
  assert.deepEqual(check, {
    id: 'feature-coverage',
    status: 'warn',
    message: '1 feature coverage gap: src/missing.ts — No mapped feature covers this changed path. Review feature mappings and trusted verification plans.',
    details: { findings: [{ path: 'src/missing.ts', reason: 'No mapped feature covers this changed path.' }] },
  });
});

test('lists at most three findings and counts the rest', () => {
  const check = featureCoverageCheck(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'], options());
  assert.equal(check?.status, 'warn');
  assert.match(check?.message ?? '', /^4 feature coverage gaps:/);
  assert.match(check?.message ?? '', /src\/a\.ts/);
  assert.match(check?.message ?? '', /src\/b\.ts/);
  assert.match(check?.message ?? '', /src\/c\.ts/);
  assert.match(check?.message ?? '', /1 additional finding/);
  assert.doesNotMatch(check?.message ?? '', /src\/d\.ts/);
  assert.equal((check?.details as { findings: readonly unknown[] }).findings.length, 4);
});

test('preserves normalized finding order and removes duplicate changed paths', () => {
  const check = featureCoverageCheck(['./src/z.ts', 'src/a.ts', 'src/z.ts', 'src/app/view.ts'], options());
  assert.deepEqual((check?.details as { findings: readonly unknown[] }).findings, [
    { path: 'src/z.ts', reason: 'No mapped feature covers this changed path.' },
    { path: 'src/a.ts', reason: 'No mapped feature covers this changed path.' },
  ]);
});

test('does not duplicate findings from overlapping duplicate feature entries', () => {
  const duplicate: Entry = {
    id: entry.id, coveredFiles: entry.coveredFiles, driverId: entry.driverId, origin: entry.origin,
  };
  const check = featureCoverageCheck(['src/app/view.ts'], options({ featureMap: [entry, duplicate] }));
  assert.deepEqual((check?.details as { findings: readonly unknown[] }).findings, [
    { path: 'src/app/view.ts', featureId: 'app', reason: 'Feature identifier is duplicated.' },
  ]);
});

test('reports missing scenario, trust, observation, and exercise as plan gaps', () => {
  const unnamed: Entry = { id: 'app', coveredFiles: ['src/app'], driverId: 'smoke', origin: trusted };
  const cases: readonly [string, FeaturePlanOptions][] = [
    ['scenario', options({ featureMap: [unnamed] })],
    ['trust', options({ isTrusted: () => false })],
    ['observation', options({ drivers: [{ ...driver, envTemplate: { SVEGA_EXPECTED_JSON: '{"ready":true}' } }], bug: true })],
    ['exercise', options({ drivers: [{ ...driver, exercise: ' ' }] })],
  ];
  for (const [name, planOptions] of cases) {
    const check = featureCoverageCheck(['src/app/view.ts'], planOptions);
    assert.equal(check?.status, 'warn', name);
    assert.equal((check?.details as { findings: readonly unknown[] }).findings.length, 1, name);
  }
});

test('shows feature IDs with findings and escapes C0 and C1 controls in text', () => {
  const unsafe: Entry = { id: 'feature\u0001\u0085', coveredFiles: ['src/app'], driverId: 'smoke', origin: trusted };
  const check = featureCoverageCheck(['src/app/view.ts', 'src/missing\u0002\u009f.ts'], options({ featureMap: [unsafe] }));
  assert.equal(check?.status, 'warn');
  assert.match(check?.message ?? '', /feature\\u0001\\u0085/);
  assert.match(check?.message ?? '', /src\/missing\\u0002\\u009f\.ts/);
  assert.doesNotMatch(check?.message ?? '', /[\u0000-\u001f\u007f-\u009f]/);
});

test('does not display verification configuration, observations, or commands', () => {
  const privateDriver: Driver = {
    ...driver, exercise: 'private-command', envTemplate: {
      SVEGA_EXPECTED_JSON: '{"secret":"expected-value"}', SVEGA_BEFORE_JSON: '{"secret":"expected-value"}',
    },
  };
  const check = featureCoverageCheck(['src/app/view.ts'], options({ drivers: [privateDriver], bug: true }));
  assert.equal(check?.status, 'warn');
  assert.match(check?.message ?? '', /valid trusted verification plan/);
  assert.doesNotMatch(check?.message ?? '', /private-command|expected-value|observed-value/);
});

test('returns JSON-safe findings and appears in the doctor text report', () => {
  const check: DoctorCheck | undefined = featureCoverageCheck(['src/unmapped.ts'], options());
  assert.ok(check);
  assert.deepEqual(JSON.parse(JSON.stringify(check)), check);
  const report: DoctorReport = {
    worktreeRoot: '/repo', status: 'warn', checks: [check],
    runtime: { entryRealpath: null, status: 'missing', build: null },
  };
  assert.match(formatDoctorReportText(report), /WARN feature-coverage/);
  assert.match(formatDoctorReportText(report), /src\/unmapped\.ts/);
});

test('reports covered paths as planned without claiming tests ran', () => {
  const check = featureCoverageCheck(['src/app/view.ts'], options());
  assert.equal(check?.status, 'ok');
  assert.match(check?.message ?? '', /changed paths have verification plans/);
  assert.match(check?.message ?? '', /no feature was executed/);
  assert.deepEqual((check?.details as { findings: readonly unknown[] }).findings, []);
});
