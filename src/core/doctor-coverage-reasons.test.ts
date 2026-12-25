import assert from 'node:assert/strict';
import test from 'node:test';
import type { PackOrigin } from '../types.js';
import { featureCoverageCheck, formatDoctorReportText } from './doctor.js';
import { planFeature, type FeaturePlanOptions } from './feature-plan.js';
import { INEXACT_NUMBER } from './observation-json.js';

type Entry = FeaturePlanOptions['featureMap'][number];
type Driver = FeaturePlanOptions['drivers'][number];

const trusted: PackOrigin = { packId: 'secret-pack', scope: 'repo' };
const untrusted: PackOrigin = { packId: 'secret-other-pack', scope: 'repo' };
const expected = '"secret-expected"';

function observing(expectedJson: string, before?: string): Driver {
  return {
    id: 'secret-driver', kind: 'cli', exercise: 'secret-command', origin: trusted,
    envTemplate: { SVEGA_EXPECTED_JSON: expectedJson, ...(before === undefined ? {} : { SVEGA_BEFORE_JSON: before }) },
  };
}

const driver = observing(expected);
const entry: Entry = {
  id: 'app', coveredFiles: ['src/app'], driverId: 'secret-driver', scenario: 'app opens', origin: trusted,
};
const healthy: Entry = { ...entry, id: 'lib', coveredFiles: ['src/lib'] };

function options(overrides: Partial<FeaturePlanOptions> = {}): FeaturePlanOptions {
  return {
    featureMap: [entry], drivers: [driver], isTrusted: (origin) => origin.packId === 'secret-pack', bug: false,
    ...overrides,
  };
}

function assertFinding(planOptions: FeaturePlanOptions, reason: string, paths = ['src/app/view.ts']): void {
  const check = featureCoverageCheck(paths, planOptions);
  assert.ok(check);
  assert.equal(check.status, 'warn');
  assert.deepEqual(check.details, { findings: [{ path: 'src/app/view.ts', featureId: 'app', reason }] });
  const text = formatDoctorReportText({
    worktreeRoot: '/repo', status: 'warn', checks: [check],
    runtime: { entryRealpath: null, status: 'missing', build: null },
  });
  assert.ok(text.includes(`src/app/view.ts (app) — ${reason}`), text);
  assert.doesNotMatch(`${JSON.stringify(check)}\n${text}`, /secret/u);
}

test('keeps usable plans clean with and without a before observation', () => {
  for (const planOptions of [options(), options({ drivers: [observing(expected, '"secret-before"')], bug: true })]) {
    assert.notEqual(typeof planFeature(entry, planOptions), 'string');
    const check = featureCoverageCheck(['src/app/view.ts'], planOptions);
    assert.equal(check?.status, 'ok');
    assert.deepEqual(check?.details, { findings: [] });
  }
});

test('names each actionable plan problem while keeping runtime messages', () => {
  const need = (what: string): string => `A valid trusted verification plan needs ${what}.`;
  const malformedBefore = need('valid JSON in SVEGA_BEFORE_JSON');
  const unselected = 'Feature app needs exactly one driver named secret-driver.';
  const noBefore = 'Driver secret-driver has no approved before observation that differs from the expected value.';
  const noExpected = 'Driver secret-driver has no valid expected JSON.';
  const cases: readonly (readonly [Partial<FeaturePlanOptions>, string, string])[] = [
    [{ featureMap: [{ ...entry, driverId: ' ' }] }, need('a nonblank feature id, driver id and scenario'),
      'Feature "app" has a blank id, driver id, or scenario.'],
    [{ featureMap: [{ ...entry, origin: untrusted }] }, need('a trusted feature'),
      'Feature app comes from a pack that is not trusted.'],
    [{ drivers: [{ ...driver, origin: untrusted }] }, need('a trusted driver'), 'Driver secret-driver is not trusted.'],
    [{ drivers: [] }, need('a matching driver, but none exists'), unselected],
    [{ drivers: [driver, driver] }, need('only one matching driver, but several exist'), unselected],
    [{ drivers: [{ id: 'secret-driver', kind: 'cli', exercise: 'secret-command', origin: trusted }] },
      need('SVEGA_EXPECTED_JSON to be set'), noExpected],
    [{ drivers: [observing('{secret')] }, need('valid JSON in SVEGA_EXPECTED_JSON'), noExpected],
    [{ drivers: [observing('9007199254740993')] }, need('exactly comparable numbers in SVEGA_EXPECTED_JSON'),
      `Driver secret-driver expected JSON ${INEXACT_NUMBER}`],
    [{ bug: true }, need('SVEGA_BEFORE_JSON to be set'), noBefore],
    [{ drivers: [observing(expected, expected)] }, need('SVEGA_BEFORE_JSON to differ from SVEGA_EXPECTED_JSON'), noBefore],
    [{ drivers: [observing(expected, '{secret')], bug: true }, malformedBefore, noBefore],
    [{ drivers: [observing(expected, '1e400')] }, need('exactly comparable numbers in SVEGA_BEFORE_JSON'),
      `Driver secret-driver before observation ${INEXACT_NUMBER}`],
  ];
  assert.equal(new Set(cases.map(([, reason]) => reason)).size, cases.length);
  for (const [overrides, reason, detail] of cases) {
    const planOptions = options(overrides);
    const [candidate] = planOptions.featureMap;
    assert.ok(candidate);
    assert.equal(planFeature(candidate, planOptions), detail);
    assertFinding(planOptions, reason);
  }
  assertFinding(options({ drivers: [observing(expected, '{secret')] }), malformedBefore);
});

test('keeps the missing scenario and exercise reasons', () => {
  const unnamed: Entry = { id: 'app', coveredFiles: ['src/app'], driverId: 'secret-driver', origin: untrusted };
  assertFinding(options({ featureMap: [unnamed] }), 'Feature has no named scenario.');
  assertFinding(options({ drivers: [{ ...driver, exercise: ' ' }] }), 'Feature driver has no exercise.');
});

test('reports only the affected path once by the first problem in order', () => {
  const calls: string[] = [];
  const foreign: Entry = { ...entry, origin: untrusted };
  const isTrusted = (origin: PackOrigin): boolean => {
    calls.push(origin.packId);
    return origin.packId === 'secret-pack';
  };
  assertFinding(
    options({ featureMap: [foreign], drivers: [], isTrusted }),
    'A valid trusted verification plan needs a trusted feature.',
    ['src/app/view.ts', './src/app/view.ts'],
  );
  assert.deepEqual(calls, ['secret-other-pack']);
  assertFinding(
    options({ featureMap: [foreign, healthy] }),
    'A valid trusted verification plan needs a trusted feature.',
    ['src/app/view.ts', 'src/lib/index.ts'],
  );
  assertFinding(options({ featureMap: [foreign, foreign] }), 'Feature identifier is duplicated.');
});
