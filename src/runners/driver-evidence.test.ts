import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FeatureMapEntry } from '../types.js';
import {
  blocked, evidenceOf,
  type FeatureDriverEvidence, type FeatureDriverReport, type FeatureDriverSteps, type MutableSteps,
} from './driver-evidence.js';
import type { FeatureDriverStep } from './service-outcome.js';

function entry(overrides: Partial<FeatureMapEntry> = {}): FeatureMapEntry {
  return { id: 'checkout', coveredFiles: ['src/checkout.ts'], driverId: 'http', ...overrides };
}

const PASS = { status: 'pass', reasons: [], steps: {}, artifacts: [] } as const;
const IDENTITY = { featureId: 'checkout', driverId: 'http' } as const;

describe('evidenceOf', () => {
  const requiredCases: readonly (readonly [string, Partial<FeatureMapEntry>, boolean])[] = [
    ['true', { required: true }, true],
    ['false', { required: false }, false],
    ['unspecified', {}, false],
  ];
  for (const [name, overrides, required] of requiredCases) {
    it(`states required as a boolean when the entry says ${name}`, () => {
      assert.deepStrictEqual(evidenceOf(entry(overrides), PASS), { ...IDENTITY, required, ...PASS });
    });
  }

  it('omits the scenario key when the entry has none', () => {
    assert.equal(Object.hasOwn(evidenceOf(entry(), PASS), 'scenario'), false);
  });

  it('carries a supplied scenario', () => {
    assert.deepStrictEqual(
      evidenceOf(entry({ scenario: 'guest buys one item' }), PASS),
      { ...IDENTITY, required: false, scenario: 'guest buys one item', ...PASS },
    );
  });

  it('carries every field of a reproduced failure and leaves its inputs unchanged', () => {
    const step: FeatureDriverStep = { command: 'exercise', exitCode: 1, timedOut: false, stdoutSha256: 'a', stderrSha256: 'b' };
    const steps: MutableSteps = {};
    steps.exercise = step;
    const fields = {
      status: 'fail',
      reasons: ['Observed value differs.'],
      expected: { total: 2 },
      observed: { total: 3 },
      workdir: 'run/checkout',
      port: 4100,
      steps,
      artifacts: [{ path: 'observed.json', sha256: 'c' }],
      reproduced: true,
    } as const;
    const source = entry({ required: true, scenario: 'guest buys one item' });
    const sourceBefore = structuredClone(source);
    const fieldsBefore = structuredClone(fields);

    assert.deepStrictEqual(evidenceOf(source, fields), {
      ...IDENTITY, required: true, scenario: 'guest buys one item', ...fieldsBefore,
    });
    assert.deepStrictEqual(source, sourceBefore);
    assert.deepStrictEqual(fields, fieldsBefore);
  });

  it('builds evidence that a report can hold', () => {
    const steps: FeatureDriverSteps = {};
    const feature: FeatureDriverEvidence = evidenceOf(entry(), { ...PASS, steps });
    const report: FeatureDriverReport = {
      status: 'pass', baseSha: 'base', headSha: 'head', changedPaths: [], uncoveredPaths: [],
      requiredFeatureIds: [], features: [feature],
    };
    assert.deepStrictEqual(report.features, [{ ...IDENTITY, required: false, ...PASS }]);
  });
});

describe('blocked', () => {
  it('reports the requested reason and claims nothing about a run', () => {
    assert.deepStrictEqual(blocked(entry({ required: true }), 'Driver is not approved.'), {
      ...IDENTITY, required: true, status: 'blocked', reasons: ['Driver is not approved.'], steps: {}, artifacts: [],
    });
  });

  it('keeps the scenario and leaves the entry unchanged', () => {
    const source = entry({ scenario: 'guest buys one item' });
    const before = structuredClone(source);
    assert.deepStrictEqual(blocked(source, 'No driver.'), {
      ...IDENTITY, required: false, scenario: 'guest buys one item',
      status: 'blocked', reasons: ['No driver.'], steps: {}, artifacts: [],
    });
    assert.deepStrictEqual(source, before);
  });

  it('gives consecutive results their own containers', () => {
    const source = entry();
    const first = blocked(source, 'No driver.');
    const second = blocked(source, 'No driver.');
    assert.notStrictEqual(first.reasons, second.reasons);
    assert.notStrictEqual(first.steps, second.steps);
    assert.notStrictEqual(first.artifacts, second.artifacts);
  });
});
