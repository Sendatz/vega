import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ExecutionCost } from './execution-cost.js';
import { summarizeExecutionCosts } from './execution-summary.js';

function row(overrides: Partial<ExecutionCost> = {}): ExecutionCost {
  return {
    runId: 'run-1',
    jobId: 'job-1',
    attempt: 0,
    phase: 'implementation',
    executionId: 'execution-1',
    source: 'harness',
    durationMs: 10,
    model: { observed: 'model-a', harness: 'claude' },
    charge: { kind: 'measured', usd: 1 },
    ...overrides,
  };
}

const measured = (usd: number): ExecutionCost['charge'] => ({ kind: 'measured', usd });
const estimated = (usd: number): ExecutionCost['charge'] => ({ kind: 'estimated', usd });
const missing: ExecutionCost['charge'] = { kind: 'missing', reason: 'provider did not report it' };

const empty = {
  durationMs: 10, executions: 1, measuredCount: 0, measuredUsd: null,
  estimatedCount: 0, estimatedUsd: null, missingCount: 0, totalMeasuredUsd: null,
};

const cases: readonly Readonly<{ name: string; rows: readonly ExecutionCost[]; expected: unknown }>[] = [
  { name: 'no rows', rows: [], expected: [] },
  {
    name: 'mixed charges stay separate and leave the measured total unknown',
    rows: [
      row({ executionId: 'a', charge: measured(2) }),
      row({ executionId: 'b', charge: estimated(3) }),
      row({ executionId: 'c', charge: missing }),
    ],
    expected: [{
      phase: 'implementation', executions: 3, durationMs: 30, measuredCount: 1, measuredUsd: 2,
      estimatedCount: 1, estimatedUsd: 3, missingCount: 1, totalMeasuredUsd: null,
    }],
  },
  {
    name: 'measured zero is an observation',
    rows: [row({ charge: measured(0) })],
    expected: [{ ...empty, phase: 'implementation', measuredCount: 1, measuredUsd: 0, totalMeasuredUsd: 0 }],
  },
  {
    name: 'estimated zero is not a missing estimate',
    rows: [row({ charge: estimated(0) })],
    expected: [{ ...empty, phase: 'implementation', estimatedCount: 1, estimatedUsd: 0 }],
  },
  {
    name: 'missing charge has no amounts',
    rows: [row({ charge: missing })],
    expected: [{ ...empty, phase: 'implementation', missingCount: 1 }],
  },
  {
    name: 'retries of one job each count',
    rows: [
      row({ executionId: 'a', attempt: 0, charge: measured(1) }),
      row({ executionId: 'b', attempt: 1, charge: measured(2) }),
      row({ executionId: 'c', attempt: 1, charge: measured(4) }),
    ],
    expected: [{
      phase: 'implementation', executions: 3, durationMs: 30, measuredCount: 3, measuredUsd: 7,
      estimatedCount: 0, estimatedUsd: null, missingCount: 0, totalMeasuredUsd: 7,
    }],
  },
  {
    name: 'ci without a model',
    rows: [row({ phase: 'ci', model: { missing: 'ci runs no model' }, charge: missing })],
    expected: [{ ...empty, phase: 'ci', missingCount: 1 }],
  },
  {
    name: 'only represented phases appear, in fixed order, with their own totals',
    rows: [
      row({ executionId: 'a', phase: 'ci', charge: estimated(5) }),
      row({ executionId: 'b', phase: 'verification', charge: measured(2) }),
    ],
    expected: [
      { ...empty, phase: 'verification', measuredCount: 1, measuredUsd: 2, totalMeasuredUsd: 2 },
      { ...empty, phase: 'ci', estimatedCount: 1, estimatedUsd: 5 },
    ],
  },
];

for (const { name, rows, expected } of cases) {
  test(name, () => assert.deepEqual(summarizeExecutionCosts(rows), expected));
}

test('row order does not change any summary', () => {
  const rows = [
    row({ executionId: 'a', phase: 'review', charge: measured(0.1) }),
    row({ executionId: 'b', phase: 'review', charge: measured(0.2) }),
    row({ executionId: 'c', phase: 'review', charge: measured(0.3) }),
    row({ executionId: 'd', charge: estimated(1) }),
  ];
  assert.deepEqual(summarizeExecutionCosts(rows.toReversed()), summarizeExecutionCosts(rows));
});

test('fails instead of reporting an overflowed or imprecise total', () => {
  for (const kind of [measured, estimated]) {
    const charge = kind(Number.MAX_VALUE);
    assert.throws(() => summarizeExecutionCosts([row({ executionId: 'a', charge }), row({ executionId: 'b', charge })]), /overflow/);
  }
  const atLimit = row({ executionId: 'a', durationMs: Number.MAX_SAFE_INTEGER });
  assert.equal(summarizeExecutionCosts([atLimit, row({ executionId: 'b', durationMs: 0 })])[0]?.durationMs, Number.MAX_SAFE_INTEGER);
  assert.throws(() => summarizeExecutionCosts([atLimit, row({ executionId: 'b', durationMs: 1 })]), /safe integer/);
});
