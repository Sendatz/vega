import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addRegression,
  decodeRecords,
  endIntervention,
  interventionFile,
  regressionFile,
  startIntervention,
} from './intervention-store.js';

const start = { taskId: 'task-1', operator: ' alex ', at: '2026-01-02T10:00:00Z' };

test('interventions number from the highest ID and keep start fields unless ending overrides them', () => {
  const first = startIntervention([], { ...start, reason: 'conflict', causeId: 'dashboard/sync' });
  assert.equal(first.item.id, 'int-1');
  assert.equal(first.item.operator, 'alex');
  const gap = startIntervention([{ ...first.item, id: 'int-7' }], start);
  assert.equal(gap.item.id, 'int-8');
  const ended = endIntervention(first.items, { taskId: 'task-1', at: '2026-01-02T10:15:00Z' });
  assert.deepEqual(ended.item, {
    ...first.item, endedAt: '2026-01-02T10:15:00.000Z', durationMs: 900_000, outcome: 'resolved',
  });
  const overridden = endIntervention(first.items, {
    taskId: 'task-1', at: start.at, outcome: 'handed-back', reason: 'returned', causeId: 'other', operator: 'alex',
  });
  assert.deepEqual([overridden.item.durationMs, overridden.item.outcome, overridden.item.reason, overridden.item.causeId],
    [0, 'handed-back', 'returned', 'other']);
});

test('ending requires exactly one matching open intervention', () => {
  const two = startIntervention(startIntervention([], start).items, start).items;
  const end = { taskId: 'task-1', at: start.at };
  assert.throws(() => endIntervention([], end), /No open intervention on task-1/);
  assert.throws(() => endIntervention(two, end), /pass --id \(int-1, int-2\)/);
  assert.throws(() => endIntervention(two, { ...end, id: 'int-3' }), /No open intervention int-3/);
  const closed = endIntervention(two, { ...end, id: 'int-2' }).items;
  assert.throws(() => endIntervention(closed, { ...end, id: 'int-2' }), /No open intervention int-2/);
  assert.equal(endIntervention(closed, end).item.id, 'int-1');
});

test('interventions reject invalid input', () => {
  const open = startIntervention([], start).items;
  const invalid: readonly [Partial<Parameters<typeof startIntervention>[1]>, RegExp][] = [
    [{ operator: '  ' }, /--by/],
    [{ at: '2026-02-30T10:00:00Z' }, /--at/],
    [{ at: '2026-01-02T10:00:00+09:00' }, /--at/],
    [{ at: 'yesterday' }, /--at/],
    [{ reason: 'a\nb' }, /--reason/],
    [{ reason: 'x'.repeat(501) }, /--reason/],
    [{ causeId: '-bad' }, /--cause/],
    [{ causeId: 'x'.repeat(129) }, /--cause/],
  ];
  for (const [change, message] of invalid) assert.throws(() => startIntervention([], { ...start, ...change }), message);
  const end = { taskId: 'task-1', at: start.at };
  assert.throws(() => endIntervention(open, { ...end, at: '2026-01-02T09:59:59Z' }), /earlier than the start/);
  assert.throws(() => endIntervention(open, { ...end, outcome: 'done' }), /--outcome/);
  assert.throws(() => endIntervention(open, { ...end, operator: 'sam' }), /started by alex/);
});

const landed = {
  taskId: 'task-1',
  reportedBy: 'alex',
  detectedAt: '2026-01-03T00:00:00Z',
  landing: { prNumber: 12, mergedAt: '2026-01-02T00:00:00Z' },
};

test('regressions take the PR from the landing, then the task, unless given', () => {
  assert.equal(addRegression([], landed).item.prNumber, 12);
  const local = { ...landed, landing: { ...landed.landing, prNumber: 0 } };
  assert.equal(addRegression([], { ...local, taskPr: 9 }).item.prNumber, 9);
  assert.equal(Object.hasOwn(addRegression([], local).item, 'prNumber'), false);
  const full = addRegression(addRegression([], landed).items, {
    ...landed, pr: '30', fixPr: '31', revertSha: 'a'.repeat(40), causeId: 'c/1', summary: ' clipped ', mergedAt: landed.landing.mergedAt,
  }).item;
  assert.deepEqual(full, {
    id: 'reg-2', taskId: 'task-1', prNumber: 30, mergedAt: '2026-01-02T00:00:00.000Z', detectedAt: '2026-01-03T00:00:00.000Z',
    reportedBy: 'alex', causeId: 'c/1', fixPrNumber: 31, revertSha: 'a'.repeat(40), summary: 'clipped',
  });
});

test('regressions reject invalid input', () => {
  const invalid: readonly [Partial<Parameters<typeof addRegression>[1]>, RegExp][] = [
    [{ detectedAt: '2026-01-01T23:59:59Z' }, /earlier than the merge/],
    [{ mergedAt: '2026-01-01T00:00:00Z' }, /differs from the recorded merge time/],
    [{ pr: '0' }, /--pr/],
    [{ fixPr: '1.5' }, /--fix-pr/],
    [{ revertSha: 'A'.repeat(40) }, /--revert-sha/],
    [{ summary: '' }, /--summary/],
    [{ reportedBy: '' }, /--by/],
  ];
  for (const [change, message] of invalid) assert.throws(() => addRegression([], { ...landed, ...change }), message);
});

test('stored records decode only when every item is consistent', () => {
  const open = startIntervention([], start).item;
  const closed = endIntervention([open], { taskId: 'task-1', at: start.at }).item;
  const regression = addRegression([], landed).item;
  assert.deepEqual(decodeRecords({ version: 1, items: [closed] }, interventionFile.isItem), [closed]);
  assert.deepEqual(decodeRecords({ version: 1, items: [regression] }, regressionFile.isItem), [regression]);
  for (const items of [[{ ...closed, durationMs: 1 }], [{ ...open, outcome: 'resolved' }], [open, open], [regression]]) {
    assert.equal(decodeRecords({ version: 1, items }, interventionFile.isItem), undefined);
  }
  assert.equal(decodeRecords({ version: 2, items: [] }, interventionFile.isItem), undefined);
  assert.equal(decodeRecords({ version: 1, items: [{ ...regression, prNumber: 0 }] }, regressionFile.isItem), undefined);
});
