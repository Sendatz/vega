import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { GateProof, WorkBinding, WorkItem, WorkObservation } from '../types.js';
import { resolveCacheRoot } from './cache.js';
import {
  applyGate,
  applyVerdict,
  createWork,
  defaultWorkStorePath,
  loadWorkStore,
  reconcile,
  needsWorkSplit,
  scopeTargetForReview,
  updateWorkStore,
  withScopeReview,
} from './work.js';
import type { WorkVerdictInput } from './work.js';
import { makeScopeDecision, scopeTargetKey } from './scope-decision.js';

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T01:00:00.000Z';
const T2 = '2026-01-01T02:00:00.000Z';
const T3 = '2026-01-01T03:00:00.000Z';
const T4 = '2026-01-01T04:00:00.000Z';
const T5 = '2026-01-01T05:00:00.000Z';
const T6 = '2026-01-01T06:00:00.000Z';

const BASE_SHA = 'a'.repeat(40);
const BASE2_SHA = '2'.repeat(40);
const HEAD_A = 'b'.repeat(40);
const HEAD_B = 'c'.repeat(40);
const HEAD_C = 'd'.repeat(40);
const TREE_A = 'e'.repeat(40);
const TREE_B = 'f'.repeat(40);
const TREE_C = '3'.repeat(40);
const PATCH_ID = '4'.repeat(40);
const FP_A = `v2:${'1'.repeat(64)}`;
const FP_B = `v2:${'5'.repeat(64)}`;
const FP_C = `v2:${'6'.repeat(64)}`;
const REJECTED_MESSAGE = 'This change was already rejected. Modify the change and run checks again.';

const BINDING: WorkBinding = {
  ownership: 'vega',
  worktreeRoot: '/worktrees/rejection',
  branch: 'svega/rejection',
  baseRef: 'refs/heads/main',
  baseSha: BASE_SHA,
};

const OBSERVED: WorkObservation = {
  worktreeExists: true,
  clean: true,
  remote: { available: false, reason: 'offline' },
};

function gateProof(headSha: string, treeSha: string, baseSha = BASE_SHA): GateProof {
  return {
    headSha,
    treeSha,
    baseSha,
    policyHash: '7'.repeat(64),
    summary: 'tsc:pass',
    checks: [{ tool: 'tsc', status: 'pass' }],
    ranAt: T2,
  };
}

function asChecksPassed(item: WorkItem): Extract<WorkItem, { readonly stage: 'checks-passed' }> {
  if (item.stage !== 'checks-passed') throw new Error(`Expected checks-passed, got ${item.stage}`);
  return item;
}

function gatedChange(id: string, headSha: string, treeSha: string): Extract<WorkItem, { readonly stage: 'checks-passed' }> {
  const created = createWork({ title: 'Rejected change', kind: 'change', ownerId: 'ana', binding: BINDING }, id, T0);
  const building = reconcile(created, { ...OBSERVED, branchHeadSha: headSha }, T1).item;
  return asChecksPassed(applyGate(building, { passed: true, proof: gateProof(headSha, treeSha) }, T2));
}

function regate(
  item: WorkItem,
  headSha: string,
  treeSha: string,
  baseSha = BASE_SHA,
  at = T4,
): Extract<WorkItem, { readonly stage: 'checks-passed' }> {
  return asChecksPassed(applyGate(item, { passed: true, proof: gateProof(headSha, treeSha, baseSha) }, at));
}

function passInput(
  item: Extract<WorkItem, { readonly stage: 'checks-passed' }>,
  deltaFingerprint?: string,
  decision: 'pass' | 'pass-notes' = 'pass',
): WorkVerdictInput {
  return {
    decision,
    prRef: `work:${item.id}`,
    verifierId: 'ben',
    headSha: item.gate.headSha,
    patchId: PATCH_ID,
    recordedAt: T6,
    ...(deltaFingerprint === undefined ? {} : { deltaFingerprint }),
  };
}

function tempStorePath(t: test.TestContext): string {
  const root = resolveCacheRoot();
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'work-rejection-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return defaultWorkStorePath(dir);
}

async function saveItem(storePath: string, item: WorkItem): Promise<void> {
  await updateWorkStore(storePath, (store) => ({
    store: { ...store, updatedAt: T6, nextSeq: 2, items: [item] },
    result: undefined,
  }));
}

function assertAlreadyRejected(run: () => unknown): void {
  assert.throws(run, (error: unknown) => error instanceof Error && error.message === REJECTED_MESSAGE);
}

test('records and reloads rejection identity on normal and retry-limit failures', async (t) => {
  const initial = gatedChange('task-1', HEAD_A, TREE_A);
  const failureWithUserIdentity = {
    decision: 'fail',
    verifierId: 'ben',
    summary: 'broken',
    deltaFingerprint: FP_A,
    headSha: HEAD_C,
    treeSha: TREE_C,
  } as WorkVerdictInput;
  const failed = applyVerdict(initial, failureWithUserIdentity, T3);
  if (failed.stage !== 'in-progress') throw new Error('normal failure did not return to in-progress');
  const candidateA = { headSha: HEAD_A, treeSha: TREE_A, deltaFingerprint: FP_A };
  assert.deepEqual(failed.history.at(-1), {
    at: T3,
    from: 'checks-passed',
    to: 'in-progress',
    cause: 'verdict',
    note: 'broken',
    implementation: { kind: 'missing' },
    rejectedChange: candidateA,
  });
  assert.deepEqual(failed.lastVerdict, { verifierId: 'ben', summary: 'broken', at: T3 });
  assert.equal(failed.failedVerdicts, 1);

  const storePath = tempStorePath(t);
  await saveItem(storePath, failed);
  assert.deepEqual((await loadWorkStore(storePath)).items, [failed]);

  const secondGate = regate(failed, HEAD_B, TREE_B);
  const secondFailure = applyVerdict(secondGate, {
    decision: 'fail', verifierId: 'ben', summary: 'still broken', deltaFingerprint: FP_B,
  }, T4);
  const thirdGate = regate(secondFailure, HEAD_C, TREE_C, BASE_SHA, T5);
  const stopped = applyVerdict(thirdGate, {
    decision: 'fail', verifierId: 'ben', summary: 'third failure', deltaFingerprint: FP_C,
  }, T6);
  if (stopped.stage !== 'stopped') throw new Error('third failure did not stop the item');
  assert.equal(stopped.failedVerdicts, 3);
  assert.equal(stopped.stop.reason, 'retry-limit-reached');
  assert.equal(stopped.stop.note, 'third failure');
  assert.deepEqual(stopped.history.at(-1), {
    at: T6,
    from: 'checks-passed',
    to: 'stopped',
    cause: 'verdict',
    note: 'retry-limit-reached',
    implementation: { kind: 'missing' },
    rejectedChange: { headSha: HEAD_C, treeSha: TREE_C, deltaFingerprint: FP_C },
  });

  await saveItem(storePath, stopped);
  assert.deepEqual((await loadWorkStore(storePath)).items, [stopped]);
});

test('legacy failure events remain untyped, load, and are never parsed as identities', async (t) => {
  const initial = gatedChange('task-1', HEAD_A, TREE_A);
  const legacySummary = `review text ${HEAD_B} ${TREE_B} ${FP_B}`;
  const failed = applyVerdict(initial, { decision: 'fail', verifierId: 'ben', summary: legacySummary }, T3);
  const event = failed.history.at(-1);
  if (event === undefined) throw new Error('missing failure event');
  assert.equal(Object.hasOwn(event, 'rejectedChange'), false);

  const storePath = tempStorePath(t);
  await saveItem(storePath, failed);
  const loaded = (await loadWorkStore(storePath)).items[0];
  if (loaded === undefined) throw new Error('missing loaded item');
  assert.deepEqual(loaded, failed);

  const fresh = regate(loaded, HEAD_B, TREE_B);
  const passed = applyVerdict(fresh, passInput(fresh), T5);
  if (passed.stage !== 'review-passed') throw new Error('legacy untyped rejection blocked a fresh pass');
  assert.equal(passed.verdict.headSha, HEAD_B);
  assert.equal(Object.hasOwn(passed.verdict, 'rejectedChange'), false);
  assert.equal(Object.hasOwn(passed.gate, 'rejectedChange'), false);
});

test('rejected-change history requires a valid object and failed-verdict placement', async (t) => {
  const initial = gatedChange('task-1', HEAD_A, TREE_A);
  const failed = applyVerdict(initial, {
    decision: 'fail', verifierId: 'ben', summary: 'broken', deltaFingerprint: FP_A,
  }, T3);
  const event = failed.history.at(-1);
  if (event === undefined) throw new Error('missing failure event');

  const storePath = tempStorePath(t);
  const writeRaw = (item: unknown): void => {
    writeFileSync(storePath, JSON.stringify({ version: 1, updatedAt: T6, nextSeq: 2, items: [item] }));
  };
  const withEvent = (replacement: unknown): unknown => ({
    ...failed,
    history: [...failed.history.slice(0, -1), replacement],
  });

  const invalidIdentities: readonly unknown[] = [
    null,
    { headSha: HEAD_A, treeSha: TREE_A, deltaFingerprint: '' },
    { headSha: HEAD_A, treeSha: TREE_A, deltaFingerprint: 'EMPTY' },
    { headSha: HEAD_A, treeSha: TREE_A, deltaFingerprint: FP_A, extra: true },
  ];
  for (const rejectedChange of invalidIdentities) {
    writeRaw(withEvent({ ...event, rejectedChange }));
    await assert.rejects(() => loadWorkStore(storePath), /Invalid work store:/);
  }

  const invalidPlacements: readonly unknown[] = [
    { ...event, to: 'review-passed' },
    { ...event, cause: 'gate' },
    { ...event, from: 'in-progress' },
  ];
  for (const replacement of invalidPlacements) {
    writeRaw(withEvent(replacement));
    await assert.rejects(() => loadWorkStore(storePath), /Invalid work store:/);
  }
});

test('A to B to A remains blocked after intervening rejected content', () => {
  const first = gatedChange('task-1', HEAD_A, TREE_A);
  const rejectedA = applyVerdict(first, {
    decision: 'fail', verifierId: 'ben', summary: 'A is broken', deltaFingerprint: FP_A,
  }, T3);
  const gateB = regate(rejectedA, HEAD_B, TREE_B);
  const rejectedB = applyVerdict(gateB, {
    decision: 'fail', verifierId: 'ben', summary: 'B is broken', deltaFingerprint: FP_B,
  }, T5);
  const returnedA = regate(rejectedB, HEAD_A, TREE_A, BASE_SHA, T6);
  assertAlreadyRejected(() => applyVerdict(returnedA, passInput(returnedA, FP_A), T6));
});

test('equivalent tree or v2 delta remains rejected on a new base', () => {
  const first = gatedChange('task-1', HEAD_A, TREE_A);
  const rejected = applyVerdict(first, {
    decision: 'fail', verifierId: 'ben', summary: 'broken', deltaFingerprint: FP_A,
  }, T3);

  const amendedSameTree = regate(rejected, HEAD_B, TREE_A, BASE2_SHA);
  assertAlreadyRejected(() => applyVerdict(amendedSameTree, passInput(amendedSameTree, FP_B), T5));

  const equivalentDelta = regate(amendedSameTree, HEAD_C, TREE_B, BASE2_SHA, T5);
  assertAlreadyRejected(() => applyVerdict(equivalentDelta, passInput(equivalentDelta, FP_A), T6));
});

test('valid different content passes even when reviewer text names it', () => {
  const first = gatedChange('task-1', HEAD_A, TREE_A);
  const rejected = applyVerdict(first, {
    decision: 'fail',
    verifierId: 'ben',
    summary: `not this text ${HEAD_B} ${TREE_B} ${FP_B}`,
    deltaFingerprint: FP_A,
  }, T3);
  const fresh = regate(rejected, HEAD_B, TREE_B);
  const passed = applyVerdict(fresh, passInput(fresh, FP_B, 'pass-notes'), T5);
  if (passed.stage !== 'review-passed') throw new Error('fresh distinct content did not pass');
  assert.deepEqual(passed.verdict, {
    prRef: 'work:task-1',
    verifierId: 'ben',
    decision: 'pass-notes',
    headSha: HEAD_B,
    patchId: PATCH_ID,
    recordedAt: T6,
  });
  const event = passed.history.at(-1);
  if (event === undefined) throw new Error('missing pass event');
  assert.equal(Object.hasOwn(event, 'rejectedChange'), false);
});

test('malformed or missing fingerprints are rejected before a positive transition', () => {
  const initial = gatedChange('task-1', HEAD_A, TREE_A);
  const invalidFingerprints: readonly unknown[] = [
    '',
    'EMPTY',
    'empty ',
    'v2:',
    `v2:${'1'.repeat(63)}`,
    `v2:${'A'.repeat(64)}`,
    0,
    null,
  ];
  for (const deltaFingerprint of invalidFingerprints) {
    const positive = { ...passInput(initial), deltaFingerprint } as WorkVerdictInput;
    assert.throws(() => applyVerdict(initial, positive, T3), /Invalid delta fingerprint/);
    const negative = {
      decision: 'fail', verifierId: 'ben', summary: 'broken', deltaFingerprint,
    } as WorkVerdictInput;
    assert.throws(() => applyVerdict(initial, negative, T3), /Invalid delta fingerprint/);
  }

  const emptyDeltaPass = applyVerdict(initial, passInput(initial, 'empty'), T3);
  assert.equal(emptyDeltaPass.stage, 'review-passed');

  const rejected = applyVerdict(initial, {
    decision: 'fail', verifierId: 'ben', summary: 'broken', deltaFingerprint: FP_A,
  }, T3);
  const fresh = regate(rejected, HEAD_B, TREE_B);
  assert.throws(() => applyVerdict(fresh, passInput(fresh), T5), /delta fingerprint/i);
});

test('one rejection event keeps implementation, scope decision and rejected identity through reload', async (t) => {
  const created = createWork({
    title: 'Rejected change',
    kind: 'change',
    ownerId: 'ana',
    model: 'claude-sonnet-5-5',
    harness: 'claude',
    binding: BINDING,
  }, 'task-1', T0);
  const building = reconcile(created, { ...OBSERVED, branchHeadSha: HEAD_A }, T1).item;
  const gated = asChecksPassed(applyGate(building, {
    passed: true,
    proof: withScopeReview(gateProof(HEAD_A, TREE_A), {
      baseSha: BASE_SHA,
      headSha: HEAD_A,
      policyHash: '7'.repeat(64),
      maxDiffLines: 10,
      changedLineCount: 20,
    }),
  }, T2));
  const target = scopeTargetForReview(gated);
  if (target === undefined) throw new Error('missing scope target');
  const scopeDecision = makeScopeDecision(target, scopeTargetKey(target), 'ben', 'split', 'too large');
  const failed = applyVerdict(gated, {
    decision: 'fail', verifierId: 'ben', summary: 'broken', deltaFingerprint: FP_A, scopeDecision,
  }, T3);

  const storePath = tempStorePath(t);
  await saveItem(storePath, failed);
  const loaded = (await loadWorkStore(storePath)).items[0];
  if (loaded === undefined) throw new Error('missing loaded item');
  assert.deepEqual(loaded.history.at(-1), {
    at: T3,
    from: 'checks-passed',
    to: 'in-progress',
    cause: 'verdict',
    note: 'broken',
    implementation: { kind: 'declared', model: 'claude-sonnet-5-5', harness: 'claude' },
    scopeDecision,
    rejectedChange: { headSha: HEAD_A, treeSha: TREE_A, deltaFingerprint: FP_A },
  });
  assert.equal(needsWorkSplit(loaded), true);
});
