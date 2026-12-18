import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { GateProof, WorkBinding, WorkItem, WorkStore } from '../types.js';
import { resolveCacheRoot } from './cache.js';
import { makeScopeDecision, scopeTargetKey } from './scope-decision.js';
import type { ScopeDecision } from './scope-decision.js';
import {
  applyGate,
  applyVerdict,
  claimActiveRun,
  createWork,
  decodeWorkStore,
  defaultWorkStorePath,
  latestScopeDecision,
  loadWorkStore,
  reconcile,
  scopeTargetForReview,
  stopWork,
  updateWorkStore,
  withScopeReview,
} from './work.js';
import type { SplitFields } from './work-split-links.js';

const NOW = '2026-12-15T02:00:00.000Z';
const NEXT = '2026-12-15T02:00:01.000Z';
const LATER = '2026-12-15T02:00:02.000Z';
const BINDING: WorkBinding = {
  ownership: 'vega',
  worktreeRoot: '/tmp/task',
  branch: 'task',
  baseRef: 'refs/heads/main',
  baseSha: 'base',
};
const PROOF: GateProof = {
  headSha: 'head',
  treeSha: 'tree',
  baseSha: 'base',
  policyHash: 'policy',
  summary: 'passed',
  checks: [],
  ranAt: NOW,
};
const RECORD = { baseSha: 'base', headSha: 'head', policyHash: 'policy', maxDiffLines: 10, changedLineCount: 11 };
const HASH = 'b'.repeat(64);
const OBSERVATION = {
  worktreeExists: true,
  branchHeadSha: 'head',
  clean: true,
  remote: { available: false, reason: 'offline' },
};

function parentWithSplit(): WorkItem {
  const created = createWork({ title: 'Parent', kind: 'change', ownerId: 'owner', binding: BINDING }, 'task-1', NOW);
  const building = reconcile(created, OBSERVATION, NOW).item;
  const gated = applyGate(building, { passed: true, proof: withScopeReview(PROOF, RECORD) }, NOW);
  const target = scopeTargetForReview(gated);
  if (target === undefined) throw new Error('Expected a scope review target');
  const decision = makeScopeDecision(target, scopeTargetKey(target), 'reviewer', 'split', 'separate child contracts');
  const split = applyVerdict(gated, { decision: 'fail', verifierId: 'reviewer', summary: 'split required', scopeDecision: decision }, NOW);
  return { ...split, pr: 42, failedVerdicts: 1, reproAttempts: 2, rebases: 3 };
}

function child(id: string): WorkItem {
  const created = createWork({ title: id, kind: 'change', ownerId: 'owner', binding: BINDING }, id, NOW);
  return reconcile(created, OBSERVATION, NOW).item;
}

function family() {
  const parent = parentWithSplit();
  const childIds = ['task-2', 'task-3'] as const;
  const linkedParent = { ...parent, splitInto: { headSha: 'head', planHash: HASH, childIds } } as WorkItem & SplitFields;
  const children = childIds.map((id, position) => ({
    ...child(id),
    splitFrom: { parentId: parent.id, position, planHash: HASH },
  } as WorkItem & SplitFields));
  const latest = (item: WorkItem): ScopeDecision | undefined => latestScopeDecision(item);
  return { parent: linkedParent, children, latest };
}

function store(items: readonly WorkItem[]): WorkStore {
  return { version: 1, updatedAt: NOW, nextSeq: 4, items };
}

async function save(path: string, current: WorkStore, items: readonly WorkItem[], updatedAt: string): Promise<void> {
  await updateWorkStore(path, () => ({ store: { ...current, updatedAt, items }, result: undefined }));
}

test('work store keeps both split links valid through child and parent transitions', async () => {
  const cacheRoot = resolveCacheRoot();
  mkdirSync(cacheRoot, { recursive: true });
  const directory = mkdtempSync(join(cacheRoot, 'work-split-store-'));
  const path = defaultWorkStorePath(directory);
  try {
    const initial = family();
    const firstChildHistoryLength = initial.children[0]?.history.length;
    const secondChildHistoryLength = initial.children[1]?.history.length;
    assert.ok(firstChildHistoryLength !== undefined && secondChildHistoryLength !== undefined);
    let current = store([initial.parent, ...initial.children]);
    await updateWorkStore(path, () => ({ store: current, result: undefined }));
    current = await loadWorkStore(path);

    const parent = current.items.find(({ id }) => id === 'task-1');
    const childA = current.items.find(({ id }) => id === 'task-2');
    const childB = current.items.find(({ id }) => id === 'task-3');
    assert.ok(parent && childA && childB);
    assert.throws(() => claimActiveRun(parent, 'gate', 123, 'blocked', NEXT, () => true), /split/i);

    const gatedChild = applyGate(childA, { passed: true, proof: { ...PROOF, headSha: 'child-head' } }, NEXT);
    await save(path, current, [parent, gatedChild, childB], NEXT);
    current = await loadWorkStore(path);
    assert.equal(current.items.find(({ id }) => id === 'task-2')?.stage, 'checks-passed');

    const stoppedChild = stopWork(childB, 'user-requested-stop', 'scope complete', LATER);
    await save(path, current, [parent, gatedChild, stoppedChild], LATER);
    current = await loadWorkStore(path);
    const stoppedParent = stopWork(parent, 'user-requested-stop', 'split work completed', LATER);
    await save(path, current, [stoppedParent, gatedChild, stoppedChild], LATER);
    const restored = await loadWorkStore(path);
    const restoredParent = restored.items.find(({ id }) => id === 'task-1');
    const restoredGated = restored.items.find(({ id }) => id === 'task-2');
    const restoredStopped = restored.items.find(({ id }) => id === 'task-3');
    assert.ok(restoredParent && restoredGated && restoredStopped);
    assert.equal(restoredParent.id, initial.parent.id);
    assert.equal(restoredGated.id, initial.children[0]?.id);
    assert.equal(restoredStopped.id, initial.children[1]?.id);
    assert.equal(restoredParent.stage, 'stopped');
    assert.equal(restoredGated.stage, 'checks-passed');
    assert.equal(restoredStopped.stage, 'stopped');
    assert.deepEqual((restoredParent as WorkItem & SplitFields).splitInto, initial.parent.splitInto);
    assert.deepEqual((restoredGated as WorkItem & SplitFields).splitFrom, initial.children[0]?.splitFrom);
    assert.deepEqual((restoredStopped as WorkItem & SplitFields).splitFrom, initial.children[1]?.splitFrom);
    assert.equal(restoredParent.pr, 42);
    assert.equal(restoredParent.rebases, 3);
    assert.equal(restoredParent.failedVerdicts, 1);
    assert.equal(restoredParent.reproAttempts, 2);
    assert.equal(restoredParent.history.length, initial.parent.history.length + 1);
    assert.equal(restoredGated.history.length, firstChildHistoryLength + 1);
    assert.equal(restoredStopped.history.length, secondChildHistoryLength + 1);
    assert.deepEqual(restoredParent.history.slice(0, -1), initial.parent.history);
    assert.deepEqual(restoredGated.history.slice(0, -1), initial.children[0]?.history);
    assert.deepEqual(restoredStopped.history.slice(0, -1), initial.children[1]?.history);
    assert.equal(restoredParent.history.at(-1)?.cause, 'stop');
    assert.equal(restoredGated.history.at(-1)?.cause, 'gate');
    assert.equal(restoredStopped.history.at(-1)?.cause, 'stop');
    assert.equal(restoredGated.history.some((event) => event.scopeDecision !== undefined), false);
    assert.equal(restoredStopped.history.some((event) => event.scopeDecision !== undefined), false);
    assert.equal(decodeWorkStore(JSON.parse(readFileSync(path, 'utf8')) as unknown)?.items.length, 3);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('store load and update reject broken split families without changing bytes', async () => {
  const cacheRoot = resolveCacheRoot();
  mkdirSync(cacheRoot, { recursive: true });
  const directory = mkdtempSync(join(cacheRoot, 'work-split-invalid-'));
  const path = defaultWorkStorePath(directory);
  try {
    const valid = family();
    const validStore = store([valid.parent, ...valid.children]);
    await updateWorkStore(path, () => ({ store: validStore, result: undefined }));
    const cases: readonly WorkStore[] = [
      store([valid.parent, valid.children[0] as WorkItem]),
      store([valid.parent, { ...(valid.children[0] as WorkItem), splitFrom: { parentId: 'elsewhere', position: 0, planHash: HASH } }, valid.children[1] as WorkItem]),
      store([{ ...valid.parent, history: [] } as WorkItem, ...valid.children]),
      store([valid.parent, { ...(valid.children[0] as WorkItem), splitFrom: { parentId: 'task-1', position: 0, planHash: HASH, invalid: true } } as unknown as WorkItem, valid.children[1] as WorkItem]),
    ];
    const validBytes = readFileSync(path);
    for (const invalid of cases) {
      assert.equal(decodeWorkStore(invalid), undefined);
      writeFileSync(path, JSON.stringify(invalid));
      await assert.rejects(loadWorkStore(path), /Invalid work store/);
      writeFileSync(path, validBytes);
      const bytesBefore = readFileSync(path);
      await assert.rejects(updateWorkStore(path, () => ({ store: invalid, result: undefined })), /Invalid work store/);
      assert.deepEqual(readFileSync(path), bytesBefore);
    }
    const legacy = store([createWork({ title: 'Legacy', kind: 'change', ownerId: 'owner', binding: BINDING }, 'task-4', NOW)]);
    assert.ok(decodeWorkStore(legacy));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
