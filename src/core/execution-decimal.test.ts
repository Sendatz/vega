import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ExecutionCost } from './execution-cost.js';
import { summarizeExecutionCosts } from './execution-summary.js';

type Kind = 'measured' | 'estimated';

function rows(amounts: readonly number[], kind: Kind = 'measured'): readonly ExecutionCost[] {
  return amounts.map((usd, index) => ({
    runId: 'run-1',
    jobId: 'job-1',
    attempt: 0,
    phase: 'implementation',
    executionId: `execution-${index}`,
    source: 'harness',
    durationMs: 10,
    model: { observed: 'model-a', harness: 'claude' },
    charge: { kind, usd },
  }));
}

function total(amounts: readonly number[], kind: Kind): number | null | undefined {
  const summary = summarizeExecutionCosts(rows(amounts, kind))[0];
  return kind === 'measured' ? summary?.measuredUsd : summary?.estimatedUsd;
}

const exact: readonly (readonly [readonly number[], number])[] = [
  [[0.1, 0.2], 0.3],
  [[0.1, 0.7], 0.8],
  [[1.005, 0.0001], 1.0051],
  [[1e-7, 2e-7], 3e-7],
  [[1, 1e-7], 1.0000001],
  [[1, 1e-15], 1.000000000000001],
  [[1.5e-7, 1.5e-7, 1.5e-7], 4.5e-7],
  [[5e-324, 5e-324], 1e-323],
  [[0, 0], 0],
  [[0, 1e-7, -0], 1e-7],
  [[Number.MAX_SAFE_INTEGER - 1, 1], Number.MAX_SAFE_INTEGER],
  [[0.5, 0.5], 1],
];

const rejected: readonly (readonly [readonly number[], RegExp])[] = [
  [[Number.MAX_SAFE_INTEGER, 1], /safe integer/],
  [[Number.MAX_SAFE_INTEGER, 2], /safe integer/],
  [[1e21], /safe integer/],
  [[Number.MAX_SAFE_INTEGER, 0.5], /safe integer/],
  [[1, 1e-16], /exactly/],
  [[1, Number.EPSILON], /exactly/],
  [[1, 5e-324], /exactly/],
  [[Number.MAX_VALUE, Number.MAX_VALUE], /overflow/],
];

for (const kind of ['measured', 'estimated'] as const) {
  for (const [amounts, expected] of exact) {
    test(`${kind} ${amounts.join(' + ')} is exactly ${expected}`, () => {
      assert.equal(total(amounts, kind), expected);
      assert.equal(total(amounts.toReversed(), kind), expected);
    });
  }
  for (const [amounts, message] of rejected) {
    test(`${kind} ${amounts.join(' + ')} is refused`, () => {
      assert.throws(() => total(amounts, kind), message);
      assert.throws(() => total(amounts.toReversed(), kind), message);
    });
  }
}

test('mixed categories are summed exactly and separately without changing duration', () => {
  const missing = rows([0]).map((row): ExecutionCost => ({ ...row, charge: { kind: 'missing', reason: 'not reported' } }));
  const mixed = [...rows([0.1, 0.2]), ...rows([0.1, 0.7], 'estimated'), ...missing];
  const expected = [{
    phase: 'implementation', executions: 5, durationMs: 50, measuredCount: 2, measuredUsd: 0.3,
    estimatedCount: 2, estimatedUsd: 0.8, missingCount: 1, totalMeasuredUsd: null,
  }];
  assert.deepEqual(summarizeExecutionCosts(mixed), expected);
  assert.deepEqual(summarizeExecutionCosts(mixed.toReversed()), expected);
  assert.equal(summarizeExecutionCosts(rows([0.1, 0.2]))[0]?.totalMeasuredUsd, 0.3);
});
