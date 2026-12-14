import assert from 'node:assert/strict';
import test from 'node:test';
import { planFeature, type PlannedFeature } from '../core/feature-plan.js';
import { blocked, evidenceOf, type FeatureDriverEvidence } from './driver-evidence.js';
import { landedOutcome } from './landed-outcome.js';
import type { FeatureDriverStep } from './service-outcome.js';

const origin = { packId: 'fixture', scope: 'repo' } as const;
const entry = {
  id: 'checkout', driverId: 'web', required: true, scenario: 'guest', coveredFiles: ['src/checkout.ts'], origin,
};
const expected = { paid: true, total: 2 };
const exercise: FeatureDriverStep = {
  command: 'buy', exitCode: 0, timedOut: false, stdoutSha256: 'a', stderrSha256: 'b',
};

function planned(value: unknown): PlannedFeature {
  const plan = planFeature(entry, {
    featureMap: [entry], bug: false, isTrusted: (source) => source === origin,
    drivers: [{
      id: entry.driverId, kind: 'web', exercise: exercise.command, origin,
      envTemplate: { SVEGA_EXPECTED_JSON: JSON.stringify(value) },
    }],
  });
  if (typeof plan === 'string') assert.fail(plan);
  return plan;
}

const plan = planned(expected);
const pass = evidenceOf(entry, {
  status: 'pass', reasons: [], steps: { exercise }, artifacts: [], expected, observed: { total: 2, paid: true },
});
const unrelated = { ...pass, featureId: 'search' };

function checkFailure(
  features: readonly FeatureDriverEvidence[], status: 'not-proven' | 'regressed', reason: RegExp,
): void {
  const result = landedOutcome(plan, features);
  assert.equal(result.status, status);
  for (const message of result.reasons) assert.match(message, /^checkout: \S/);
  assert.match(result.reasons.join(' '), reason);
}

test('a unique, clean result passes with reordered properties despite unrelated failures', () => {
  const other = { ...unrelated, status: 'fail', reasons: ['Search failed.'], observed: false } as const;
  assert.deepEqual(landedOutcome(plan, [other, pass]), { status: 'passed', reasons: [] });
});

test('another pass cannot replace missing evidence or resolve duplicates', () => {
  checkFailure([unrelated], 'not-proven', /missing|no evidence|not run/i);
  checkFailure([pass, unrelated, pass], 'not-proven', /duplicate|multiple/i);
  checkFailure([pass, { ...pass, driverId: 'other', observed: false }], 'not-proven', /duplicate|multiple/i);
});

test('wrong or blocked evidence cannot prove a pass or a regression', () => {
  for (const observed of [expected, false]) {
    checkFailure([unrelated, { ...pass, observed, driverId: 'other' }], 'not-proven', /driver/i);
    checkFailure([unrelated, { ...pass, observed, scenario: 'member' }], 'not-proven', /scenario/i);
    checkFailure([unrelated, { ...pass, observed, required: false }], 'not-proven', /required/i);
    checkFailure([unrelated, { ...blocked(entry, 'No approval.'), observed }], 'not-proven', /No approval\./);
  }
});

test('the landed expectation decides even when the driver claims a pass', () => {
  for (const observed of [false, null]) {
    const evidence = { ...pass, expected: observed, observed };
    checkFailure([unrelated, evidence], 'regressed', /observ/i);
    assert.deepEqual(landedOutcome(planned(observed), [evidence]), { status: 'passed', reasons: [] });
  }
  const failed = { ...pass, status: 'fail', observed: { total: 3 }, reasons: ['Wrong price.'] } as const;
  checkFailure([failed], 'regressed', /Wrong price\./);
});

test('exercise exit 1 proves a regression without an observation, exit 2 does not', () => {
  function failure(exitCode: number): FeatureDriverEvidence {
    return evidenceOf(entry, {
      status: 'fail', steps: { exercise: { ...exercise, exitCode } }, reasons: ['Driver output.'], artifacts: [],
    });
  }
  checkFailure([failure(1)], 'regressed', /Driver output\./);
  checkFailure([failure(2)], 'not-proven', /Driver output\./);
  checkFailure([{ ...pass, steps: failure(1).steps }], 'regressed', /exercise/i);
});

test('a pass needs an observation, a successful exercise and no reported problems', () => {
  checkFailure([{ ...pass, observed: undefined }], 'not-proven', /observ/i);
  checkFailure([{ ...pass, steps: {} }], 'not-proven', /exercise/i);
  checkFailure([{ ...pass, status: 'fail' }], 'not-proven', /fail|pass/i);
  checkFailure([{ ...pass, reasons: [' ', 'Artifact missing.'] }], 'not-proven', /Artifact missing\./);
  for (const issue of [{ exitCode: 2 }, { exitCode: null }, { timedOut: true }]) {
    checkFailure([{ ...pass, steps: { exercise: { ...exercise, ...issue } } }], 'not-proven', /exercise/i);
  }
});

test('service startup, readiness and teardown failures cannot prove a regression or pass', () => {
  for (const name of ['start', 'diagnose', 'teardown']) {
    for (const issue of [{ exitCode: 1 }, { timedOut: true }]) {
      const steps = { exercise, [name]: { ...exercise, command: name, ...issue } };
      checkFailure([{ ...pass, steps }], 'not-proven', new RegExp(name, 'i'));
    }
  }
});

test('a clean service stop accepts a signal or exit 143 after successful teardown', () => {
  const start = { ...exercise, command: 'serve', exitCode: 143 };
  const teardown = { ...exercise, command: 'stop' };
  for (const steps of [{ exercise, start: { ...start, exitCode: null } }, { exercise, start, teardown }]) {
    assert.deepEqual(landedOutcome(plan, [{ ...pass, steps }]), { status: 'passed', reasons: [] });
  }
  checkFailure([{ ...pass, steps: { exercise, start } }], 'not-proven', /start/i);
});
