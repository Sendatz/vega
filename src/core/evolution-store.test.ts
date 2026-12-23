import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addDetectorBacktest,
  addStructuralFix,
  backtestFile,
  defaultBacktestStorePath,
  defaultStructuralFixStorePath,
  EVOLUTION_LAYERS,
  structuralFixFile,
} from './evolution-store.js';

const backtest = {
  ruleId: 'no-console', recordedAt: '2026-01-02T10:00:00Z', passed: true, promoted: true,
  sampleCount: 2, truePositives: 1, trueNegatives: 1, falsePositives: 0, falseNegatives: 0,
};
const fix = { causeId: 'dashboard/sync', layer: 'types', recordedBy: 'alex', recordedAt: '2026-01-02T10:00:00Z', summary: 'Closed union' };

test('evolution store paths sit inside the evidence directory', () => {
  assert.match(defaultBacktestStorePath('/evidence'), /backtests\.json$/);
  assert.match(defaultStructuralFixStorePath('/evidence'), /structural-fixes\.json$/);
});

test('detector backtests get sequential IDs and normalized times', () => {
  const first = addDetectorBacktest([], backtest);
  const second = addDetectorBacktest(first.items, { ...backtest, causeId: 'dashboard/sync' });
  assert.equal(first.item.id, 'bt-1');
  assert.equal(first.item.recordedAt, '2026-01-02T10:00:00.000Z');
  assert.equal(second.item.id, 'bt-2');
  assert.equal(second.item.causeId, 'dashboard/sync');
  assert.equal(second.items.every(backtestFile.isItem), true);
});

test('detector backtests reject inconsistent input', () => {
  assert.throws(() => addDetectorBacktest([], { ...backtest, passed: false }), /cannot be promoted/);
  assert.throws(() => addDetectorBacktest([], { ...backtest, sampleCount: 3 }), /add up to the sample count/);
  assert.throws(() => addDetectorBacktest([], { ...backtest, truePositives: -1, trueNegatives: 3 }), /non-negative/);
  assert.throws(() => addDetectorBacktest([], { ...backtest, ruleId: 'bad id' }), /stable ID/);
  assert.throws(() => addDetectorBacktest([], { ...backtest, causeId: '-x' }), /--cause/);
  assert.throws(() => addDetectorBacktest([], { ...backtest, recordedAt: '2026-02-30T00:00:00Z' }), /ISO-8601/);
  const { item } = addDetectorBacktest([], backtest);
  for (const broken of [{ id: 'fix-1' }, { passed: false }, { promoted: 'yes' }, { sampleCount: 5 }, { ruleId: 1 }]) {
    assert.equal(backtestFile.isItem({ ...item, ...broken }), false);
  }
});

test('structural fixes accept every layer and optional references', () => {
  let items = addStructuralFix([], { ...fix, ruleId: 'no-console', pr: '12', commitSha: 'a'.repeat(40) }).items;
  assert.deepEqual(items[0], {
    id: 'fix-1', causeId: 'dashboard/sync', layer: 'types', recordedBy: 'alex', recordedAt: '2026-01-02T10:00:00.000Z',
    summary: 'Closed union', ruleId: 'no-console', prNumber: 12, commitSha: 'a'.repeat(40),
  });
  for (const layer of EVOLUTION_LAYERS) items = addStructuralFix(items, { ...fix, layer }).items;
  assert.equal(items.at(-1)?.id, 'fix-7');
  assert.equal(items.every(structuralFixFile.isItem), true);
});

test('structural fixes reject invalid input', () => {
  assert.throws(() => addStructuralFix([], { ...fix, layer: 'production' }), /--layer must be one of design, types, static-rules, runtime-checks, formal-models, review/);
  assert.throws(() => addStructuralFix([], { ...fix, summary: 'a\nb' }), /--summary/);
  assert.throws(() => addStructuralFix([], { ...fix, recordedBy: ' ' }), /--by/);
  assert.throws(() => addStructuralFix([], { ...fix, pr: '0' }), /--pr/);
  assert.throws(() => addStructuralFix([], { ...fix, commitSha: 'A'.repeat(40) }), /--commit/);
  const { item } = addStructuralFix([], fix);
  for (const broken of [{ id: 'fix-0' }, { layer: 'production' }, { prNumber: 1.5 }, { causeId: undefined }]) {
    assert.equal(structuralFixFile.isItem({ ...item, ...broken }), false);
  }
});
