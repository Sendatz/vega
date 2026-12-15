import assert from 'node:assert/strict';
import test from 'node:test';
import { createWork } from './core/work.js';
import { reconcileObservedSnapshot } from './cli-work-snapshot.js';
import type { WorkBinding, WorkItem, WorkObservation, WorkStore } from './types.js';

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T01:00:00.000Z';
const T2 = '2026-01-01T02:00:00.000Z';
const T3 = '2026-01-01T03:00:00.000Z';
const SHA = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

const binding: WorkBinding = {
  ownership: 'vega',
  worktreeRoot: '/tmp/snapshot',
  branch: 'svega/snapshot',
  baseRef: 'refs/heads/main',
  baseSha: SHA,
};

function item(id: string): WorkItem {
  return createWork({ title: id, kind: 'change', ownerId: 'owner', binding }, id, T0);
}

function observation(branchHeadSha = SHA): WorkObservation {
  return { worktreeExists: true, branchHeadSha, clean: true, remote: { available: false, reason: 'offline' } };
}

function store(items: readonly WorkItem[], updatedAt = T0): WorkStore {
  return { version: 1, updatedAt, nextSeq: items.length + 1, items };
}

test('discards observations for rows changed since the snapshot, including equal-timestamp task edits', () => {
  const before = item('task-1');
  const changed = { ...before, title: 'new task title' };
  const current = store([changed]);
  const result = reconcileObservedSnapshot(current, [before], { 'task-1': observation(HEAD) }, T2);

  assert.strictEqual(result.store, current);
  assert.strictEqual(result.store.items[0], changed);
  assert.deepEqual([...result.staleIds], ['task-1']);
  assert.deepEqual(result.observations, {});
  assert.deepEqual(result.changes, []);
});

test('discards a stale remote merge when the current task head changed', () => {
  const before = item('task-2');
  const changed = { ...before, binding: { ...binding, baseSha: HEAD } };
  const seen: WorkObservation = {
    ...observation(HEAD),
    remote: { available: true, pr: { number: 3, state: 'merged', headSha: SHA, ci: 'passing' } },
  };
  const result = reconcileObservedSnapshot(store([changed]), [before], { 'task-2': seen }, T2);

  assert.equal(result.store.items[0]?.stage, 'created');
  assert.strictEqual(result.store.items[0], changed);
  assert.deepEqual([...result.staleIds], ['task-2']);
});

test('marks removed and missing open snapshot rows stale but ignores added and terminal rows', () => {
  const removed = item('task-3');
  const missing = item('task-4');
  const added = item('task-5');
  const terminal = { ...item('task-6'), stage: 'stopped' } as WorkItem;
  const current = store([added, terminal]);
  const result = reconcileObservedSnapshot(current, [removed, missing, terminal], { 'task-3': observation(), 'orphan': observation() }, T2);

  assert.deepEqual([...result.staleIds].sort(), ['task-3', 'task-4']);
  assert.deepEqual(result.observations, {});
  assert.deepEqual(result.store.items, [added, terminal]);
  assert.strictEqual(result.store, current);
});

test('clears stale active runs and reconciles only unchanged selected siblings', () => {
  const selected = item('task-7');
  const withRun: WorkItem = { ...selected, activeRun: { kind: 'gate', pid: 2147483647, token: 'stale', startedAt: T1 } };
  const sibling = item('task-8');
  const current = store([withRun, sibling]);
  const result = reconcileObservedSnapshot(current, [withRun], { 'task-7': observation(HEAD), 'orphan': observation() }, T2);

  assert.equal(result.store.items[0]?.stage, 'in-progress');
  assert.equal(result.store.items[0]?.activeRun, undefined);
  assert.strictEqual(result.store.items[1], sibling);
  assert.equal(result.changes.length, 1);
  assert.equal(result.changes[0]?.id, 'task-7');
  assert.deepEqual(Object.keys(result.observations), ['task-7']);
  assert.deepEqual([...result.staleIds], []);
});

test('does not move item timestamps backward when now predates the store timestamp', () => {
  const selected = item('task-9');
  const current = store([selected], T3);
  const initial = structuredClone(current.items);
  const input = { 'task-9': observation(HEAD) };
  const result = reconcileObservedSnapshot(current, initial, input, T1);

  assert.ok(Date.parse(result.store.updatedAt) >= Date.parse(current.updatedAt));
  assert.ok(Date.parse(result.store.items[0]?.updatedAt ?? '') >= Date.parse(selected.updatedAt));
  assert.deepEqual(current.items, initial);
  assert.deepEqual(input, { 'task-9': observation(HEAD) });
  assert.deepEqual(result.observations, input);
  assert.equal(result.store.items[0]?.stage, 'in-progress');
  assert.equal(result.store.items[0]?.updatedAt, T3);
  assert.equal(result.changes[0]?.event.at, T3);
});

test('compares store, item, and now timestamps by instant while preserving the winning ISO string', () => {
  const cases = [
    {
      name: 'now is latest across an offset store timestamp',
      storeAt: '2026-01-01T00:00:00-05:00',
      itemAt: '2026-01-01T04:59:59.999Z',
      now: '2026-01-01T05:00:00.001Z',
      expected: '2026-01-01T05:00:00.001Z',
    },
    {
      name: 'store is latest across an offset now timestamp',
      storeAt: '2026-01-01T00:00:00-05:00',
      itemAt: '2026-01-01T04:59:59.999Z',
      now: '2026-01-01T02:00:00.000Z',
      expected: '2026-01-01T00:00:00-05:00',
    },
    {
      name: 'item is latest across lower-precision store and now timestamps',
      storeAt: '2026-01-01T05:00:00Z',
      itemAt: '2026-01-01T05:00:00.001Z',
      now: '2026-01-01T00:00:00.000-05:00',
      expected: '2026-01-01T05:00:00.001Z',
    },
  ];

  for (const timestampCase of cases) {
    const selected = { ...item(timestampCase.name), updatedAt: timestampCase.itemAt };
    const current = store([selected], timestampCase.storeAt);
    const result = reconcileObservedSnapshot(current, [selected], { [selected.id]: observation(HEAD) }, timestampCase.now);

    assert.equal(result.store.updatedAt, timestampCase.expected, timestampCase.name);
    assert.equal(result.store.items[0]?.updatedAt, timestampCase.expected, timestampCase.name);
    assert.equal(result.changes[0]?.event.at, timestampCase.expected, timestampCase.name);
  }
});

test('does not write timestamps that cannot be compared safely', () => {
  const selected = item('task-10');
  const current = store([selected], 'not-a-timestamp');
  const result = reconcileObservedSnapshot(current, [selected], { 'task-10': observation(HEAD) }, T2);

  assert.strictEqual(result.store, current);
  assert.strictEqual(result.store.items[0], selected);
  assert.deepEqual(result.changes, []);
  assert.deepEqual(result.observations, {});
  assert.deepEqual([...result.staleIds], ['task-10']);
});
