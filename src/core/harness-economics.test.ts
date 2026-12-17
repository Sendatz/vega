import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeHarnessModels } from './harness-economics.js';
import type { ModelRunSample } from './routing-economics.js';

type Summary = ReturnType<typeof summarizeHarnessModels>[number];
type Row = readonly [Summary['harness'], Summary['model'], number];

const base: ModelRunSample = {
  runId: 'run-1',
  targetId: 'codex',
  passed: true,
  timestamp: '2026-01-01T00:00:00.000Z',
  jobId: 'job-1',
  attempt: 1,
};
const named: ModelRunSample = { ...base, model: 'vendor-large-1' };
const codex: ModelRunSample = { ...named, harness: 'codex' };
const claude: ModelRunSample = { ...named, harness: 'claude' };
const later = '2026-01-02T00:00:00.000Z';

function rows(samples: readonly ModelRunSample[]): Row[] {
  return summarizeHarnessModels(samples).map(({ harness, model, totalRuns }) => [harness, model, totalRuns]);
}

const identityCases: readonly (readonly [string, readonly ModelRunSample[], readonly Row[]])[] = [
  ['no samples', [], []],
  ['a model without a harness is not attributed from its target', [named], [[null, 'vendor-large-1', 1]]],
  ['an unknown harness value keeps the model', [Object.assign({}, named, { harness: 'other-tool' })],
    [[null, 'vendor-large-1', 1]]],
  ['missing, blank and old alias models share one unknown row', [
    { ...base, harness: 'codex' },
    { ...base, runId: 'run-2', model: ' ', harness: 'codex' },
    { ...base, runId: 'run-3', model: 'sonnet', harness: 'claude' },
    { ...base, runId: 'run-4', model: 'codex', harness: 'codex' },
  ], [[null, null, 4]]],
  ['tied conflicting models are attributed to neither', [codex, { ...codex, model: 'vendor-small-1' }],
    [[null, null, 1]]],
  ['tied conflicting harnesses keep only the model', [codex, claude], [[null, 'vendor-large-1', 1]]],
  ['an incomplete tied row does not split a pair', [codex, named, base], [['codex', 'vendor-large-1', 1]]],
  ['a later row replaces the earlier harness', [codex, { ...claude, timestamp: later }],
    [['claude', 'vendor-large-1', 1]]],
  ['one model on two harnesses stays separate', [codex, { ...claude, runId: 'run-2' }],
    [['claude', 'vendor-large-1', 1], ['codex', 'vendor-large-1', 1]]],
  ['a retry that switches harness stays separate', [codex, { ...claude, attempt: 2 }],
    [['claude', 'vendor-large-1', 1], ['codex', 'vendor-large-1', 1]]],
  ['distinct jobs of one run each count', [codex, { ...codex, jobId: 'job-2' }], [['codex', 'vendor-large-1', 2]]],
  ['rows sort by harness then model in binary order with unknowns last', [
    { ...base, runId: 'run-1' },
    { ...named, runId: 'run-2' },
    { ...codex, runId: 'run-3', model: 'vendor-large-1' },
    { ...codex, runId: 'run-4', model: 'Vendor/Large-1' },
    { ...claude, runId: 'run-5' },
  ], [
    ['claude', 'vendor-large-1', 1],
    ['codex', 'Vendor/Large-1', 1],
    ['codex', 'vendor-large-1', 1],
    [null, 'vendor-large-1', 1],
    [null, null, 1],
  ]],
];

for (const [name, samples, expected] of identityCases) {
  test(name, () => {
    assert.deepStrictEqual(rows(samples), expected);
    assert.deepStrictEqual(rows([...samples].reverse()), expected);
  });
}

const costCases: readonly (readonly [string, readonly (number | undefined)[], Omit<Summary, 'harness' | 'model'>])[] = [
  ['a true zero cost is priced', [0],
    { totalRuns: 1, passedRuns: 1, failedRuns: 0, pricedRuns: 1, unpricedRuns: 0, pricedCostUsd: 0, totalCostUsd: 0 }],
  ['a missing cost is unpriced, not zero', [undefined],
    { totalRuns: 1, passedRuns: 1, failedRuns: 0, pricedRuns: 0, unpricedRuns: 1, pricedCostUsd: null, totalCostUsd: null }],
  ['a partly priced pair has no total', [0.5, undefined],
    { totalRuns: 2, passedRuns: 2, failedRuns: 0, pricedRuns: 1, unpricedRuns: 1, pricedCostUsd: 0.5, totalCostUsd: null }],
];

for (const [name, costs, expected] of costCases) {
  test(name, () => {
    const samples = costs.map((costUsd, index) =>
      ({ ...codex, runId: `run-${index}`, ...(costUsd === undefined ? {} : { costUsd }) }));

    assert.deepStrictEqual(summarizeHarnessModels(samples),
      [{ harness: 'codex', model: 'vendor-large-1', ...expected }]);
  });
}

test('a failed run counts against its own pair only', () => {
  const summaries = summarizeHarnessModels([codex, { ...claude, runId: 'run-2', passed: false }]);

  assert.deepStrictEqual(summaries.map(({ harness, passedRuns, failedRuns }) => [harness, passedRuns, failedRuns]),
    [['claude', 0, 1], ['codex', 1, 0]]);
});
