import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireLock, releaseLock } from './lock.js';
import {
  addDetectorBacktest,
  addStructuralFix,
  backtestFile,
  defaultBacktestStorePath,
  defaultStructuralFixStorePath,
  EVOLUTION_LAYERS,
  loadRecords,
  structuralFixFile,
  withBacktestRecorder,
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
  assert.throws(() => addDetectorBacktest([], { ...backtest, ruleId: ' ' }), /--id must be non-empty/);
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

test('rule IDs are kept verbatim for backtests and structural fixes', () => {
  for (const ruleId of ['@team/no-console', 'no console', ' padded ', 'ルール']) {
    const recorded = addDetectorBacktest([], { ...backtest, ruleId }).item;
    const fixed = addStructuralFix([], { ...fix, ruleId }).item;
    assert.equal(recorded.ruleId, ruleId);
    assert.equal(fixed.ruleId, ruleId);
    assert.equal(backtestFile.isItem(recorded), true);
    assert.equal(structuralFixFile.isItem(fixed), true);
  }
  assert.throws(() => addStructuralFix([], { ...fix, ruleId: ' ' }), /--rule must be non-empty/);
});

test('a held work lock refuses the backtest recorder before it runs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'svega-evolution-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let runs = 0;
  const run = async () => { runs += 1; };
  const lock = await acquireLock(dir, 'work');
  await assert.rejects(withBacktestRecorder(dir, run, 0), /Lock work is held/);
  assert.equal(runs, 0);
  await releaseLock(lock);
  const item = await withBacktestRecorder(dir, (record) => record(backtest), 0);
  assert.deepEqual(await loadRecords(dir, backtestFile), { available: true, items: [item] });
});
