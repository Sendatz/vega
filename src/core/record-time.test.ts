import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addDetectorBacktest,
  addStructuralFix,
  backtestFile,
  structuralFixFile,
} from './evolution-store.js';
import {
  addRegression,
  decodeRecords,
  endIntervention,
  interventionFile,
  regressionFile,
  startIntervention,
} from './intervention-store.js';

test('an explicit empty UTC time is refused on write and on load', () => {
  const at = '2026-01-02T10:00:00Z';
  const refusal = (name: string) => ({ message: `${name} must be an ISO-8601 UTC time such as 2026-01-31T10:00:00Z` });
  const start = { taskId: 'task-1', operator: 'alex', at };
  const landed = { taskId: 'task-1', reportedBy: 'alex', detectedAt: at, landing: { prNumber: 7, mergedAt: at } };
  const backtest = {
    ruleId: 'no-console', recordedAt: at, passed: true, promoted: false,
    sampleCount: 1, truePositives: 1, trueNegatives: 0, falsePositives: 0, falseNegatives: 0,
  };
  const fix = { causeId: 'logging/raw', layer: 'types', recordedBy: 'alex', recordedAt: at, summary: 'Closed union' };
  const open = startIntervention([], start);
  const regression = addRegression([], landed);
  const tested = addDetectorBacktest([], backtest);
  const fixed = addStructuralFix([], fix);
  const before = structuredClone(open.items);

  assert.throws(() => startIntervention(open.items, { ...start, at: '' }), refusal('--at'));
  assert.throws(() => endIntervention(open.items, { taskId: 'task-1', at: '' }), refusal('--at'));
  assert.deepEqual(open.items, before);
  assert.throws(() => addRegression([], { ...landed, detectedAt: '' }), refusal('--detected-at'));
  assert.throws(() => addRegression([], { ...landed, mergedAt: '' }), refusal('--merged-at'));
  assert.throws(() => addDetectorBacktest([], { ...backtest, recordedAt: '' }), refusal('--at'));
  assert.throws(() => addStructuralFix([], { ...fix, recordedAt: '' }), refusal('--at'));

  const ended = endIntervention(open.items, { taskId: 'task-1', at: '2026-01-02T10:00:00.5Z' });
  assert.deepEqual([ended.item.endedAt, ended.item.durationMs], ['2026-01-02T10:00:00.500Z', 500]);

  assert.deepEqual(decodeRecords({ version: 1, items: open.items }, interventionFile.isItem), open.items);
  assert.equal(decodeRecords({ version: 1, items: [{ ...open.item, startedAt: '' }] }, interventionFile.isItem), undefined);
  assert.equal(decodeRecords({ version: 1, items: [{ ...regression.item, mergedAt: '' }] }, regressionFile.isItem), undefined);
  assert.equal(decodeRecords({ version: 1, items: [{ ...regression.item, detectedAt: '' }] }, regressionFile.isItem), undefined);
  assert.equal(decodeRecords({ version: 1, items: [{ ...tested.item, recordedAt: '' }] }, backtestFile.isItem), undefined);
  assert.equal(decodeRecords({ version: 1, items: [{ ...fixed.item, recordedAt: '' }] }, structuralFixFile.isItem), undefined);
});
