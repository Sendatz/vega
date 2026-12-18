import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { GateProof, WorkBinding, WorkItem, WorkObservation, WorkStore } from '../types.js';
import { resolveCacheRoot } from './cache.js';
import { makeScopeDecision, scopeTargetKey } from './scope-decision.js';
import { splitProgress, persistWorkSplit } from './work-split-store-update.js';
import type { NewWork } from './work.js';
import { applyGate, applyLanding, applyVerdict, createWork, defaultWorkStorePath, loadWorkStore, reconcile, scopeTargetForReview, stopWork, updateWorkStore, withScopeReview } from './work.js';

const NOW = '2026-12-15T02:00:00.000Z';
const NEXT = '2026-12-15T02:00:01.000Z';
const LATER = '2026-12-15T02:00:02.000Z';
const BINDING: WorkBinding = { ownership: 'vega', worktreeRoot: '/tmp/task', branch: 'task', baseRef: 'refs/heads/main', baseSha: 'base' };
const OBSERVATION: WorkObservation = { worktreeExists: true, branchHeadSha: 'head', clean: true, remote: { available: false, reason: 'offline' } };
const PROOF: GateProof = { headSha: 'head', treeSha: 'tree', baseSha: 'base', policyHash: 'policy', summary: 'passed', checks: [], ranAt: NOW };
const RECORD = { baseSha: 'base', headSha: 'head', policyHash: 'policy', maxDiffLines: 10, changedLineCount: 11 };

function work(id: string, binding: WorkBinding = BINDING): WorkItem {
  return reconcile(createWork({ title: id, kind: 'change', ownerId: 'owner', binding }, id, NOW), OBSERVATION, NOW).item;
}

function splitParent(id: string, binding: WorkBinding): WorkItem {
  const inProgress = work(id, binding);
  const gated = applyGate(inProgress, { passed: true, proof: withScopeReview({ ...PROOF, headSha: 'head' }, RECORD) }, NOW);
  const target = scopeTargetForReview(gated);
  if (target === undefined) throw new Error('Expected a scope review target');
  const decision = makeScopeDecision(target, scopeTargetKey(target), 'reviewer', 'split', 'separate contracts');
  return applyVerdict(gated, { decision: 'fail', verifierId: 'reviewer', summary: 'split required', scopeDecision: decision }, NOW);
}

function plan(prefix: string): readonly NewWork[] {
  return [0, 1].map((index) => ({
    title: `${prefix}-${index}`,
    kind: 'change',
    contract: `Implement ${prefix}-${index}`,
    ownerId: 'owner',
    binding: { ...BINDING, worktreeRoot: `/tmp/${prefix}-${index}`, branch: `${prefix}-${index}` },
  }));
}

function rootStore(): WorkStore {
  return { version: 1, updatedAt: NOW, nextSeq: 2, items: [splitParent('task-1', BINDING)] };
}

function merged(item: WorkItem): WorkItem {
  const active = reconcile(item, OBSERVATION, NEXT).item;
  const gated = applyGate(active, { passed: true, proof: { ...PROOF, headSha: 'head' } }, NEXT);
  const reviewed = applyVerdict(gated, { decision: 'pass', verifierId: 'reviewer', prRef: 'PR-1', headSha: 'head', patchId: 'patch', recordedAt: NEXT }, NEXT);
  return applyLanding(reviewed, { prNumber: 1, mode: 'full', mergedAt: LATER }, LATER);
}

async function fixture(): Promise<{ readonly directory: string; readonly path: string }> {
  const cacheRoot = resolveCacheRoot();
  mkdirSync(cacheRoot, { recursive: true });
  const directory = mkdtempSync(join(cacheRoot, 'work-split-store-update-'));
  const path = defaultWorkStorePath(directory);
  await updateWorkStore(path, () => ({ store: rootStore(), result: undefined }));
  return { directory, path };
}

test('persists identical concurrent split requests once and reloads the same IDs', async () => {
  const { directory, path } = await fixture();
  try {
    const [first, second] = await Promise.all([
      persistWorkSplit(path, 'task-1', 'head', plan('same'), NEXT),
      persistWorkSplit(path, 'task-1', 'head', plan('same'), NEXT),
    ]);
    assert.deepEqual(first, second);
    assert.deepEqual(first.childIds, ['task-2', 'task-3']);
    assert.equal(first.complete, false);
    assert.equal((await loadWorkStore(path)).items.length, 3);
    assert.deepEqual(await splitProgress(await loadWorkStore(path), 'task-1'), first);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('allows only one conflicting concurrent split plan to persist', async () => {
  const { directory, path } = await fixture();
  try {
    const results = await Promise.allSettled([
      persistWorkSplit(path, 'task-1', 'head', plan('first'), NEXT),
      persistWorkSplit(path, 'task-1', 'head', plan('second'), NEXT),
    ]);
    assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
    assert.equal(results.filter(({ status }) => status === 'rejected').length, 1);
    assert.equal((await loadWorkStore(path)).items.length, 3);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('rejects invalid edits without persisting and keeps store time monotonic', async () => {
  const { directory, path } = await fixture();
  try {
    const before = readFileSync(path);
    await assert.rejects(persistWorkSplit(path, 'task-1', 'wrong-head', plan('bad'), NEXT));
    assert.deepEqual(readFileSync(path), before);
    const created = await persistWorkSplit(path, 'task-1', 'head', plan('valid'), LATER);
    assert.equal(created.complete, false);
    await assert.rejects(persistWorkSplit(path, 'task-1', 'head', plan('conflict'), NEXT));
    assert.deepEqual((await loadWorkStore(path)).updatedAt, LATER);
    assert.deepEqual(await persistWorkSplit(path, 'task-1', 'head', plan('valid'), NEXT), created);
    assert.equal((await loadWorkStore(path)).updatedAt, LATER);
    assert.throws(() => splitProgress({ ...rootStore(), items: [] }, 'task-1'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('reports nested outstanding leaves through parent stop and never merges a parent', async () => {
  const { directory, path } = await fixture();
  try {
    await persistWorkSplit(path, 'task-1', 'head', plan('outer'), NEXT);
    let current = await loadWorkStore(path);
    const splitChild = current.items.find(({ id }) => id === 'task-2');
    if (splitChild === undefined || splitChild.splitFrom === undefined) throw new Error('Expected a split child');
    const nested = splitParent('task-2', splitChild.binding);
    const nestedItem = { ...nested, splitFrom: splitChild.splitFrom };
    current = { ...current, items: current.items.map((item) => item.id === 'task-2' ? nestedItem : item) };
    await updateWorkStore(path, () => ({ store: current, result: undefined }));
    await persistWorkSplit(path, 'task-2', 'head', plan('inner'), LATER);
    current = await loadWorkStore(path);
    const leaves = current.items.filter((item) => item.id === 'task-3' || item.id === 'task-4' || item.id === 'task-5');
    const leafA = leaves.find((item) => item.id === 'task-4');
    const leafB = leaves.find((item) => item.id === 'task-5');
    const outerLeaf = leaves.find((item) => item.id === 'task-3');
    assert.ok(leafA && leafB && outerLeaf);
    const stopped = stopWork(leafA, 'user-requested-stop', 'needs follow up', LATER);
    const failed = applyGate(reconcile(outerLeaf, OBSERVATION, NEXT).item, {
      passed: false,
      failure: { headSha: 'head', failing: ['check failed'], ranAt: NEXT },
    }, NEXT);
    const stoppedParent = stopWork(current.items[0] as WorkItem, 'user-requested-stop', 'parent work paused', LATER);
    const withStops = { ...current, items: current.items.map((item) => item.id === stopped.id ? stopped : item.id === failed.id ? failed : item.id === stoppedParent.id ? stoppedParent : item) };
    await updateWorkStore(path, () => ({ store: withStops, result: undefined }));
    assert.deepEqual(splitProgress(await loadWorkStore(path), 'task-1'), {
      parentId: 'task-1', childIds: ['task-2', 'task-3'], pendingLeafIds: ['task-4', 'task-5', 'task-3'], complete: false,
    });
    const latest = await loadWorkStore(path);
    const completeStore = { ...latest, items: latest.items.map((item) => item.id === 'task-4' ? merged(leafA) : item.id === 'task-5' ? merged(leafB) : item.id === 'task-3' ? merged(failed) : item) };
    await updateWorkStore(path, () => ({ store: completeStore, result: undefined }));
    const progress = splitProgress(await loadWorkStore(path), 'task-1');
    assert.deepEqual(progress.pendingLeafIds, []);
    assert.equal(progress.complete, true);
    assert.equal((await loadWorkStore(path)).items.find(({ id }) => id === 'task-1')?.stage, 'stopped');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
