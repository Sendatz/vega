import assert from 'node:assert/strict';
import { test } from 'node:test';

import { averageCostText } from './cli-economics-display.js';
import { summarizeModelEconomics } from './core/routing-economics.js';

test('averageCostText keeps unknown, measured zero and partial averages distinct', () => {
  const run = (runId: string, targetId: string, costUsd?: number) => ({
    runId, targetId, passed: true, timestamp: '2026-01-01T00:00:00Z', ...(costUsd === undefined ? {} : { costUsd }),
  });
  const rows = summarizeModelEconomics([run('1', 'a'), run('2', 'b', 0), run('3', 'c', 2), run('4', 'c')]);

  assert.deepEqual(rows.map(averageCostText), ['unknown', '0.0000', '2.0000 (partial: 1/2 priced)']);
});
