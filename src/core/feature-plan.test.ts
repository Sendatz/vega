import assert from 'node:assert/strict';
import test from 'node:test';
import type { PackOrigin } from '../types.js';
import { canonicalValue, planFeature, type FeaturePlanOptions } from './feature-plan.js';
import { INEXACT_NUMBER } from './observation-json.js';

type Entry = FeaturePlanOptions['featureMap'][number];
type Driver = FeaturePlanOptions['drivers'][number];

const trusted: PackOrigin = { packId: 'trusted', scope: 'repo' };
const untrusted: PackOrigin = { packId: 'untrusted', scope: 'repo' };

const entry: Entry = {
  id: 'app', coveredFiles: ['src'], driverId: 'cli', scenario: 'app starts', required: true, origin: trusted,
};

function driverWith(envTemplate?: Readonly<Record<string, string>>): Driver {
  return {
    id: 'cli', kind: 'cli', exercise: 'exercise-app', origin: trusted,
    ...(envTemplate === undefined ? {} : { envTemplate }),
  };
}

const driver = driverWith({ SVEGA_EXPECTED_JSON: '{"state":"fixed","extra":true}' });
const expected = '{"extra":true,"state":"fixed"}';
const requirement = { featureId: 'app', driverId: 'cli', expected, command: 'exercise-app', scenario: 'app starts' };

function options(overrides: Partial<FeaturePlanOptions> = {}): FeaturePlanOptions {
  return {
    featureMap: [entry], drivers: [driver], isTrusted: (origin) => origin.packId === 'trusted', bug: false, ...overrides,
  };
}

function observing(expectedJson: string, beforeJson?: string): Driver {
  return driverWith({
    SVEGA_EXPECTED_JSON: expectedJson,
    ...(beforeJson === undefined ? {} : { SVEGA_BEFORE_JSON: beforeJson }),
  });
}

test('plans a change without a before observation', () => {
  assert.deepEqual(planFeature(entry, options()), { entry, driver, requirement });
});

test('plans a change without a scenario when no before observation is approved', () => {
  const unnamed: Entry = { id: 'app', coveredFiles: ['src'], driverId: 'cli', origin: trusted };
  assert.deepEqual(planFeature(unnamed, options()), {
    entry: unnamed, driver,
    requirement: { featureId: 'app', driverId: 'cli', expected, command: 'exercise-app' },
  });
});

test('sorts keys at every depth and keeps array order', () => {
  assert.equal(
    canonicalValue({ b: [{ d: 1, c: null }, 2, 1], a: 'x' }),
    '{"a":"x","b":[{"c":null,"d":1},2,1]}',
  );
});

test('plans a named failure with a distinct approved before observation', () => {
  const failing = observing('{"state":"fixed","extra":true}', '{"state":"broken","extra":true}');
  for (const bug of [true, false]) {
    assert.deepEqual(planFeature(entry, options({ drivers: [failing], bug })), {
      entry, driver: failing,
      requirement: { ...requirement, bug: { failureReason: '{"extra":true,"state":"broken"}' } },
    }, `bug: ${bug}`);
  }
});

test('requires an exact, differing before observation', () => {
  const missing = 'Driver cli has no approved before observation that differs from the expected value.';
  const json = '{"state":"fixed","extra":true}';
  const cases: readonly (readonly [string | undefined, boolean, string])[] = [
    [undefined, true, missing],
    ['{no', true, missing],
    ['', false, missing],
    ['{"extra":true,"state":"fixed"}', true, missing],
    ['{"extra":true,"state":"fixed"}', false, missing],
    ['9007199254740993', true, `Driver cli before observation ${INEXACT_NUMBER}`],
    ['1e400', false, `Driver cli before observation ${INEXACT_NUMBER}`],
  ];
  for (const [before, bug, reason] of cases) {
    const result = planFeature(entry, options({ drivers: [observing(json, before)], bug }));
    assert.equal(result, reason, `before: ${String(before)}, bug: ${bug}`);
  }
});

test('requires exact expected JSON', () => {
  const invalid = 'Driver cli has no valid expected JSON.';
  const cases: readonly (readonly [Driver, string])[] = [
    [driverWith(), invalid],
    [driverWith({ SVEGA_BEFORE_JSON: '1' }), invalid],
    [observing(''), invalid],
    [observing('{no'), invalid],
    [observing('9007199254740993'), `Driver cli expected JSON ${INEXACT_NUMBER}`],
    [observing('{"v":1e400,"v":0}'), `Driver cli expected JSON ${INEXACT_NUMBER}`],
  ];
  for (const [candidate, reason] of cases) {
    assert.equal(planFeature(entry, options({ drivers: [candidate] })), reason, JSON.stringify(candidate.envTemplate));
  }
});

test('requires a named scenario for a before-run', () => {
  const unnamed: Entry = { id: 'app', coveredFiles: ['src'], driverId: 'cli', origin: trusted };
  assert.equal(
    planFeature(unnamed, options({ drivers: [observing('1', '2')], bug: true })),
    'Feature app needs a named scenario for its before-run.',
  );
});

test('rejects a blank id, driver id, or scenario', () => {
  for (const blank of [{ id: ' ' }, { id: '' }, { driverId: ' ' }, { scenario: '\t' }]) {
    const candidate: Entry = { ...entry, ...blank };
    assert.equal(
      planFeature(candidate, options()),
      `Feature "${candidate.id}" has a blank id, driver id, or scenario.`,
      JSON.stringify(blank),
    );
  }
});

test('rejects a feature from an untrusted pack', () => {
  assert.equal(
    planFeature({ ...entry, origin: untrusted }, options()),
    'Feature app comes from a pack that is not trusted.',
  );
});

test('requires exactly one trusted driver', () => {
  const ambiguous = 'Feature app needs exactly one driver named cli.';
  const cases: readonly (readonly [readonly Driver[], string])[] = [
    [[], ambiguous],
    [[{ ...driver, id: 'other' }], ambiguous],
    [[driver, driver], ambiguous],
    [[driver, { ...driver, origin: untrusted }], ambiguous],
    [[{ ...driver, origin: untrusted }], 'Driver cli is not trusted.'],
  ];
  for (const [drivers, reason] of cases) {
    assert.equal(planFeature(entry, options({ drivers })), reason);
  }
});
