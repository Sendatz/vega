import assert from 'node:assert/strict';
import test from 'node:test';
import { compareExperiment, parseExperiment, summarizeExperiment } from './experiment.js';

type Json = Record<string, unknown>;

function attempt(overrides: Json = {}): Json {
  return {
    implementationUsd: 1,
    verificationUsd: 0.5,
    ciUsd: 0.25,
    humanMinutes: 2,
    firstFeedbackMs: 1000,
    ...overrides,
  };
}

function trial(priceTier: string, gate: string, overrides: Json = {}): Json {
  return {
    taskId: 't1',
    baseSha: 'abc',
    repeat: 0,
    model: priceTier === 'low' ? 'small' : 'big',
    priceTier,
    gate,
    observationDays: 30,
    attempts: [attempt()],
    accepted: true,
    heldOutPassed: true,
    regressed: false,
    ...overrides,
  };
}

function fourArms(overrides: Json = {}): Json[] {
  return [
    trial('low', 'legacy', overrides),
    trial('low', 'hardened', overrides),
    trial('reference', 'legacy', overrides),
    trial('reference', 'hardened', overrides),
  ];
}

test('summarizes all four arms in a fixed order', () => {
  const result = compareExperiment({ trials: fourArms().reverse() });
  assert.deepStrictEqual(
    result.arms.map((arm) => `${arm.priceTier}/${arm.gate}`),
    ['low/legacy', 'low/hardened', 'reference/legacy', 'reference/hardened'],
  );
  assert.equal(result.pairedTrials, 1);
  assert.equal(result.observationDays, 30);
  const first = result.arms[0];
  assert.equal(first?.totalUsd, 1.75);
  assert.equal(first?.costPerSuccessUsd, 1.75);
  assert.equal(first?.firstPassRate, 1);
  assert.equal(first?.model, 'small');
});

test('counts retries, full failure costs, wrong accepts and wrong rejects', () => {
  const trials = [
    trial('low', 'legacy', {
      repeat: 0,
      attempts: [attempt({ firstFeedbackMs: 100 }), attempt({ firstFeedbackMs: 900 })],
    }),
    trial('low', 'legacy', { repeat: 1, regressed: true }),
    trial('low', 'legacy', { repeat: 2, accepted: false }),
    trial('low', 'legacy', { repeat: 3, accepted: false, heldOutPassed: false }),
  ];
  const [arm] = summarizeExperiment({ trials }).arms;
  assert.equal(arm?.trials, 4);
  assert.equal(arm?.attempts, 5);
  assert.equal(arm?.retries, 1);
  assert.equal(arm?.firstPass, 1);
  assert.equal(arm?.firstPassRate, 0.25);
  assert.equal(arm?.successes, 1);
  assert.equal(arm?.wrongAccepts, 1);
  assert.equal(arm?.wrongRejects, 1);
  assert.equal(arm?.totalUsd, 8.75);
  assert.equal(arm?.costPerSuccessUsd, 8.75);
  assert.equal(arm?.humanMinutes, 10);
  assert.equal(arm?.firstFeedbackMsMean, 775);
});

test('zero successes give null cost per success', () => {
  const [arm] = summarizeExperiment({ trials: [trial('low', 'legacy', { accepted: false })] }).arms;
  assert.equal(arm?.successes, 0);
  assert.equal(arm?.costPerSuccessUsd, null);
  assert.equal(arm?.totalUsd, 1.75);
});

test('unknown values stay null and are never treated as free', () => {
  const [arm] = summarizeExperiment({
    trials: [trial('low', 'legacy', { attempts: [attempt({ ciUsd: null, humanMinutes: null, firstFeedbackMs: null })] })],
  }).arms;
  assert.equal(arm?.implementationUsd, 1);
  assert.equal(arm?.ciUsd, null);
  assert.equal(arm?.totalUsd, null);
  assert.equal(arm?.costPerSuccessUsd, null);
  assert.equal(arm?.humanMinutes, null);
  assert.equal(arm?.firstFeedbackMsMean, null);
});

test('rejects malformed and partial data', () => {
  const bad: unknown[] = [
    null,
    {},
    { trials: [] },
    { trials: [trial('low', 'legacy', { attempts: [] })] },
    { trials: [trial('low', 'legacy', { attempts: [attempt({ ciUsd: undefined })] })] },
    { trials: [trial('low', 'legacy', { attempts: [attempt({ ciUsd: -1 })] })] },
    { trials: [trial('low', 'legacy', { attempts: [attempt({ ciUsd: Number.NaN })] })] },
    { trials: [trial('low', 'legacy', { attempts: [attempt({ ciUsd: '1' })] })] },
    { trials: [trial('mid', 'legacy')] },
    { trials: [trial('low', 'strict')] },
    { trials: [trial('low', 'legacy', { accepted: 'yes' })] },
    { trials: [trial('low', 'legacy', { repeat: 1.5 })] },
    { trials: [trial('low', 'legacy', { taskId: ' ' })] },
    { trials: [trial('low', 'legacy', { observationDays: 0 })] },
    { trials: [{ taskId: 't1' }] },
  ];
  for (const input of bad) {
    assert.throws(() => parseExperiment(input), /invalid experiment/);
    assert.throws(() => compareExperiment(input), /invalid experiment/);
  }
});

test('rejects mismatched cohorts', () => {
  const mismatched: Json[][] = [
    [trial('low', 'legacy'), trial('low', 'hardened', { observationDays: 60 })],
    [trial('low', 'legacy'), trial('low', 'legacy')],
    [trial('low', 'legacy'), trial('low', 'hardened', { repeat: 1 })],
    [trial('low', 'legacy'), trial('low', 'hardened', { baseSha: 'other' })],
    [trial('low', 'legacy'), trial('low', 'legacy', { repeat: 1 }), trial('low', 'hardened')],
    [trial('low', 'legacy'), trial('low', 'legacy', { repeat: 1, model: 'other' })],
  ];
  for (const trials of mismatched) {
    assert.throws(() => summarizeExperiment({ trials }), /mismatched experiment/);
    assert.throws(() => compareExperiment({ trials }), /mismatched experiment/);
  }
});

test('compareExperiment requires all four arms; summarizeExperiment allows partial', () => {
  for (let drop = 0; drop < 4; drop += 1) {
    const trials = fourArms().filter((_, index) => index !== drop);
    assert.throws(() => compareExperiment({ trials }), /missing arm/);
    assert.equal(summarizeExperiment({ trials }).arms.length, 3);
  }
  assert.throws(() => compareExperiment({ trials: [trial('low', 'legacy')] }), /missing arm/);
});

test('requires one model per price tier across gates', () => {
  const trials = fourArms();
  trials[1] = trial('low', 'hardened', { model: 'other' });
  assert.throws(() => compareExperiment({ trials }), /one model per price tier/);
  assert.throws(() => summarizeExperiment({ trials }), /one model per price tier/);
  const refMismatch = fourArms();
  refMismatch[3] = trial('reference', 'hardened', { model: 'other' });
  assert.throws(() => compareExperiment({ trials: refMismatch }), /one model per price tier/);
});
