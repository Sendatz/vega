import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkBinding, WorkItem, WorkObservation, WorkStore } from '../types.js';
import { blockingGateDisplayIds } from './gate-admission.js';
import { assertActiveRunToken, claimActiveRun, createWork, decodeWorkStore, reconcile, stopWork } from './work.js';

const NOW = '2026-01-01T00:00:00.000Z';
const LATER = '2026-01-01T01:00:00.000Z';
const BINDING: WorkBinding = {
  ownership: 'vega', worktreeRoot: '/tmp/task', branch: 'svega/task-1', baseRef: 'refs/heads/main', baseSha: 'a'.repeat(40),
};
const COMMITTED: WorkObservation = {
  worktreeExists: true, branchHeadSha: 'b'.repeat(40), clean: true, remote: { available: false, reason: 'offline' },
};
const created = createWork({ title: 'Task', kind: 'change', ownerId: 'owner', binding: BINDING }, 'task-1', NOW);
const building = reconcile(created, COMMITTED, NOW).item;

function storeOf(item: WorkItem): WorkStore {
  return { version: 1, updatedAt: LATER, nextSeq: 2, items: [item] };
}

test('a stop drops the live claim in the same transition and keeps the reason and history', () => {
  for (const [kind, item] of [['repro', created], ['gate', building]] as const) {
    const claimed = claimActiveRun(item, kind, process.pid, 'run', LATER);
    const stopped = stopWork(claimed, 'user-requested-stop', 'halt', LATER);
    assert.equal('activeRun' in stopped, false, kind);
    assert.deepEqual(stopped, stopWork(item, 'user-requested-stop', 'halt', LATER), kind);
    assert.deepEqual(stopped.history, [...item.history, {
      at: LATER, from: item.stage, to: 'stopped', cause: 'stop', note: 'user-requested-stop: halt',
    }], kind);
    assert.throws(() => assertActiveRunToken(stopped, 'run'), /changed concurrently/, kind);
    assert.equal(claimed.activeRun?.token, 'run', kind);
  }
});

test('a legacy stopped entry with a claim loads unchanged and holds no check capacity', () => {
  const claimed = claimActiveRun(building, 'gate', process.pid, 'run', LATER);
  const legacy: WorkItem = {
    ...stopWork(building, 'user-requested-stop', 'halt', LATER),
    activeRun: { kind: 'gate', pid: process.pid, token: 'run', startedAt: LATER },
  };
  assert.deepEqual(decodeWorkStore(storeOf(legacy)), storeOf(legacy));
  assert.strictEqual(reconcile(legacy, COMMITTED, LATER).item, legacy);
  assert.throws(() => stopWork(legacy, 'user-requested-stop', 'again', LATER), /terminal stage stopped/);
  assert.deepEqual(blockingGateDisplayIds(storeOf(claimed), 'task-2', () => true), ['task-1']);
  assert.deepEqual(blockingGateDisplayIds(storeOf(legacy), 'task-2', () => true), []);
});
