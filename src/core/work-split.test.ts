import assert from 'node:assert/strict';
import test from 'node:test';
import type { GateProof, WorkBinding, WorkItem, WorkStore, WorkObservation } from '../types.js';
import { makeScopeDecision, scopeTargetKey } from './scope-decision.js';
import { applyGate, applyVerdict, createWork, decodeWorkStore, reconcile, scopeTargetForReview, stopWork, withScopeReview } from './work.js';
import type { NewWork } from './work.js';
import { splitWork } from './work-split.js';

const NOW = '2026-12-15T02:00:00.000Z';
const NEXT = '2026-12-15T02:00:01.000Z';
const BASE: WorkBinding = { ownership: 'vega', worktreeRoot: '/tmp/task', branch: 'task-1', baseRef: 'refs/heads/main', baseSha: 'base' };
const OBSERVATION: WorkObservation = { worktreeExists: true, branchHeadSha: 'head', clean: true, remote: { available: false, reason: 'offline' } };
const PROOF: GateProof = { headSha: 'head', treeSha: 'tree', baseSha: 'base', policyHash: 'policy', summary: 'passed', checks: [], ranAt: NOW };

function parent(): WorkItem {
  const created = createWork({ title: 'Parent', kind: 'change', ownerId: 'owner', binding: BASE }, 'task-1', NOW);
  const inProgress = reconcile(created, OBSERVATION, NOW).item;
  const gated = applyGate(inProgress, { passed: true, proof: withScopeReview(PROOF, { baseSha: 'base', headSha: 'head', policyHash: 'policy', maxDiffLines: 10, changedLineCount: 11 }) }, NOW);
  const target = scopeTargetForReview(gated);
  if (target === undefined) throw new Error('Expected scope review target');
  const decision = makeScopeDecision(target, scopeTargetKey(target), 'reviewer', 'split', 'separate contracts');
  return applyVerdict(gated, { decision: 'fail', verifierId: 'reviewer', summary: 'split', scopeDecision: decision }, NOW);
}

const children: readonly NewWork[] = [
  { title: 'Child A', kind: 'change', contract: 'Implement A', ownerId: 'owner-a', binding: { ...BASE, worktreeRoot: '/tmp/task-a', branch: 'task-a' } },
  { title: 'Child B', kind: 'bug', contract: 'Fix B', ownerId: 'owner-b', binding: { ...BASE, worktreeRoot: '/tmp/task-b', branch: 'task-b' } },
];
const initial: WorkStore = { version: 1, updatedAt: NOW, nextSeq: 2, items: [parent()] };
function at(items: readonly WorkItem[], index: number): WorkItem {
  const item = items[index];
  if (item === undefined) throw new Error(`Missing work item at ${index}`);
  return item;
}

test('creates a complete split family and preserves the parent and existing counters', () => {
  const source = { ...initial, items: [{ ...at(initial.items, 0), pr: 42, rebases: 3, failedVerdicts: 2, reproAttempts: 4 }] };
  const result = splitWork(source, 'task-1', 'head', children, NEXT);
  assert.deepEqual(result.childIds, ['task-2', 'task-3']);
  assert.equal(result.store.items.length, 3);
  const splitParent = result.store.items[0];
  assert.ok(splitParent);
  assert.equal(splitParent.pr, 42);
  assert.equal(splitParent.rebases, 3);
  assert.equal(splitParent.failedVerdicts, 2);
  assert.equal(splitParent.reproAttempts, 4);
  assert.deepEqual(splitParent.history, at(initial.items, 0).history);
  assert.deepEqual((splitParent as WorkItem & { gate?: unknown }).gate, (at(initial.items, 0) as WorkItem & { gate?: unknown }).gate);
  assert.equal((splitParent as WorkItem & { splitInto?: unknown }).splitInto !== undefined, true);
  assert.equal(result.store.items[1]?.kind, 'change');
  assert.equal(result.store.items[2]?.kind, 'bug');
  assert.equal(result.store.items[1]?.contract, 'Implement A');
  assert.equal(result.store.items[1]?.history.some((event) => event.scopeDecision !== undefined), false);
});

test('replays the plan unchanged after child progress and parent stop', () => {
  const first = splitWork(initial, 'task-1', 'head', children, NEXT);
  const changedChild = { ...at(first.store.items, 1), title: 'Changed child' };
  const stoppedParent = stopWork(at(first.store.items, 0), 'user-requested-stop', 'complete', NEXT);
  const changed = { ...first.store, items: [stoppedParent, changedChild, at(first.store.items, 2)] };
  const reloaded = decodeWorkStore(JSON.parse(JSON.stringify(changed)) as unknown);
  assert.ok(reloaded);
  assert.deepEqual(splitWork(reloaded, 'task-1', 'head', children, 'later').store, reloaded);
});

test('rejects invalid decisions, head, child contracts, duplicate bindings and conflicting plans', () => {
  assert.throws(() => splitWork(initial, 'task-1', 'wrong-head', children, NEXT));
  const childA = children[0];
  const childB = children[1];
  if (childA === undefined || childB === undefined) throw new Error('Missing child fixtures');
  assert.throws(() => splitWork(initial, 'task-1', 'head', [childA, { ...childB, contract: '  ' }], NEXT));
  assert.throws(() => splitWork(initial, 'task-1', 'head', [childA, { ...childB, binding: childA.binding }], NEXT));
  const first = splitWork(initial, 'task-1', 'head', children, NEXT);
  assert.throws(() => splitWork(first.store, 'task-1', 'head', [{ ...childA, title: 'conflict' }, childB], NEXT));
});
