import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentTarget } from './core/agent-router.js';
import { summarizeActualModels, summarizeModelEconomics, type ModelRunSample } from './core/routing-economics.js';
import { actualModelLines, averageCostText, costAdvantageNote } from './cli-economics-display.js';

function sample(runId: string, targetId: string, overrides: Partial<ModelRunSample> = {}): ModelRunSample {
  return { runId, targetId, passed: true, timestamp: '2026-01-01T00:00:00Z', ...overrides };
}

const targets: readonly AgentTarget[] = [
  { id: 'priced', harness: 'claude' },
  { id: 'missing', harness: 'codex' },
  { id: 'partial', harness: 'gemini' },
];

function economicsFor(targetId: string, samples: readonly ModelRunSample[]) {
  const summary = summarizeModelEconomics(samples).find(({ targetId: id }) => id === targetId);
  assert.ok(summary);
  return summary;
}

test('averageCostText formats complete cost and measured zero to four decimals', () => {
  const samples = [
    sample('complete-1', 'complete', { costUsd: 1.2 }),
    sample('complete-2', 'complete', { costUsd: 0.00004 }),
    sample('zero', 'zero', { costUsd: 0 }),
  ];

  assert.equal(averageCostText(economicsFor('complete', samples)), '0.6000');
  assert.equal(averageCostText(economicsFor('zero', samples)), '0.0000');
});

test('averageCostText distinguishes missing and partial measurements', () => {
  const samples = [
    sample('missing-1', 'missing'),
    sample('partial-1', 'partial', { costUsd: 2 }),
    sample('partial-2', 'partial'),
  ];

  assert.equal(averageCostText(economicsFor('missing', samples)), 'unknown');
  assert.equal(averageCostText(economicsFor('partial', samples)), '2.0000 (partial: 1/2 priced)');
});

test('actualModelLines handles complete zero, partial, missing, absent model, duplicates, and no samples', () => {
  const samples = [
    sample('free', 'target', { model: 'free-model', costUsd: 0 }),
    sample('partial-1', 'target', { model: 'partial-model', costUsd: 1.25 }),
    sample('partial-2', 'target', { model: 'partial-model' }),
    sample('unknown', 'target', { model: 'unknown-model' }),
    sample('unnamed', 'target', { costUsd: 0.5 }),
    sample('latest', 'target', { model: 'old-model', costUsd: 9 }),
    sample('latest', 'target', { model: 'latest-model', timestamp: '2026-01-02T00:00:00Z', costUsd: 0 }),
  ];

  assert.deepEqual(actualModelLines(summarizeActualModels(samples)), [
    'model\truns\tpassed\tpriced\tcost (USD)',
    'free-model\t1\t1\t1/1\t0.0000',
    'latest-model\t1\t1\t1/1\t0.0000',
    'partial-model\t2\t2\t1/2\tunknown (partial: 1.2500 from priced runs)',
    'unknown-model\t1\t1\t0/1\tunknown',
    'not specified\t1\t1\t1/1\t0.5000',
  ]);
  assert.deepEqual(actualModelLines(summarizeActualModels([])), []);
});

test('costAdvantageNote reports every configured target in coverage order', () => {
  const economics = summarizeModelEconomics([
    sample('priced-1', 'priced', { costUsd: 0 }),
    sample('priced-2', 'priced', { costUsd: 1 }),
    sample('covered', 'covered', { costUsd: 3 }),
    sample('partial-1', 'partial', { costUsd: 2 }),
    sample('partial-2', 'partial'),
  ]);

  assert.equal(costAdvantageNote(targets, economics), '; no proven cost advantage (priced runs: priced 2/2, missing 0/0, partial 1/2)');
  const priced = targets.find(({ id }) => id === 'priced');
  assert.ok(priced);
  assert.equal(costAdvantageNote([priced, { id: 'covered', harness: 'codex' }], economics), '');
  const partial = targets.find(({ id }) => id === 'partial');
  assert.ok(partial);
  assert.equal(costAdvantageNote([partial], economics), '; no proven cost advantage (priced runs: partial 1/2)');
});
