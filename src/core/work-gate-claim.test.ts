import assert from 'node:assert/strict';
import test from 'node:test';
import type { GateProof, VerdictRecord, WorkBinding, WorkItem, WorkObservation } from '../types.js';
import { carriedReviewForGate, reopenCarriedReviewForGate } from './work-gate-claim.js';
import {
  applyGate, applyVerdict, claimActiveRun, clearStaleActiveRun, createWork, decodeWorkStore, markLandingPending, reconcile,
} from './work.js';

type ReviewedItem = Extract<WorkItem, { readonly stage: 'review-passed' }>;

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T01:00:00.000Z';
const T2 = '2026-01-01T02:00:00.000Z';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const NEXT = 'c'.repeat(40);
const OTHER = 'd'.repeat(40);
const BINDING: WorkBinding = {
  ownership: 'vega', worktreeRoot: '/tmp/task', branch: 'svega/task-1', baseRef: 'refs/heads/main', baseSha: BASE,
};
const PROOF: GateProof = {
  headSha: HEAD, treeSha: 'tree', baseSha: BASE, policyHash: 'policy', summary: 'passed', checks: [], ranAt: T0,
};
const CARRY: WorkObservation = {
  worktreeExists: true, branchHeadSha: NEXT, clean: true,
  verdictValid: { valid: true, carriedByPatchId: true, reason: 'carried' },
  remote: { available: false, reason: 'offline' },
};
const RECORD: VerdictRecord = {
  prRef: 'work:task-1', headSha: HEAD, baseSha: BASE, patchId: 'patch', ownerId: 'owner', verifierId: 'reviewer',
  decision: 'pass', summary: 'Reviewed', liveEvidence: ['observed'], gateSummary: 'passed', gateLoosening: [], recordedAt: T0,
};

function asReviewed(item: WorkItem): ReviewedItem {
  assert.ok(item.stage === 'review-passed', item.stage);
  return item;
}

function reviewed(): ReviewedItem {
  const created = createWork({ title: 'Task', kind: 'change', ownerId: 'owner', binding: BINDING }, 'task-1', T0);
  const building = reconcile(created, {
    worktreeExists: true, branchHeadSha: HEAD, clean: true, remote: { available: false, reason: 'offline' },
  }, T0).item;
  const checked = applyGate(building, { passed: true, proof: PROOF }, T0);
  return asReviewed(applyVerdict(checked, {
    decision: 'pass', prRef: 'work:task-1', verifierId: 'reviewer', headSha: HEAD, patchId: 'patch', recordedAt: T0,
  }, T0));
}

function carried(): ReviewedItem {
  return asReviewed(reconcile({ ...reviewed(), pr: 42 }, CARRY, T1).item);
}

test('only a proven carry on the observed head can reopen a reviewed task', () => {
  const item = carried();
  assert.equal(carriedReviewForGate(item, CARRY), item);
  const { verdictValid: _proof, ...unproven } = CARRY;
  const refused: readonly (readonly [string, WorkItem, WorkObservation | undefined])[] = [
    ['missing observation', item, undefined],
    ['missing carry proof', item, unproven],
    ['invalid review', item, { ...CARRY, verdictValid: { valid: false, carriedByPatchId: false, reason: 'changed' } }],
    ['valid without carry', item, { ...CARRY, verdictValid: { valid: true, carriedByPatchId: false, reason: 'same head' } }],
    ['head moved again', item, { ...CARRY, branchHeadSha: OTHER }],
    ['same reviewed head', reviewed(), { ...CARRY, branchHeadSha: HEAD }],
    ['queued landing', markLandingPending(item, 'queued', T1), CARRY],
    ['pending landing', markLandingPending(item, 'pending-auto-merge', T1), CARRY],
  ];
  for (const [name, candidate, seen] of refused) assert.equal(carriedReviewForGate(candidate, seen), undefined, name);
});

test('a claim withdraws every active approval of its own change and nothing else', () => {
  const related: readonly VerdictRecord[] = [
    RECORD, { ...RECORD, prRef: 'work:w1', headSha: OTHER }, { ...RECORD, prRef: '#42' },
    { ...RECORD, prRef: '42', headSha: NEXT, decision: 'pass-notes', recordedAt: T1 },
  ];
  const unrelated: readonly VerdictRecord[] = [
    { ...RECORD, prRef: '7' }, { ...RECORD, prRef: 'work:task-2' }, { ...RECORD, prRef: '42', patchId: 'other' },
    { ...RECORD, prRef: '42', decision: 'fail' }, { ...RECORD, prRef: '42', retired: true },
  ];
  const reopened = reopenCarriedReviewForGate(carried(), [...unrelated, ...related], NEXT, T2);
  assert.deepEqual(reopened.history.at(-1)?.retiredReviews,
    related.map(({ prRef, headSha, recordedAt }) => ({ prRef, headSha, recordedAt })));
});

test('a claim refuses a moved head or a review that no longer authorizes the task', () => {
  const changes: readonly Partial<VerdictRecord>[] = [
    { headSha: NEXT }, { baseSha: NEXT }, { recordedAt: T1 }, { prRef: '#42' }, { patchId: 'other' },
    { decision: 'fail' }, { retired: true },
  ];
  for (const change of changes) {
    assert.throws(() => reopenCarriedReviewForGate(carried(), [{ ...RECORD, ...change }], NEXT, T2),
      /recorded review changed/, JSON.stringify(change));
  }
  assert.throws(() => reopenCarriedReviewForGate(carried(), [RECORD], OTHER, T2), /recorded review changed/);
});

test('an interrupted refresh keeps the withdrawal and cannot restore the approval', () => {
  const claimed = asReviewed(claimActiveRun(carried(), 'gate', process.pid, 'token', T2));
  const reopened = reopenCarriedReviewForGate(claimed, [RECORD], NEXT, T2);
  const { gate: _gate, verdict: _verdict, ...kept } = claimed;
  assert.deepEqual(reopened, {
    ...kept,
    stage: 'in-progress',
    updatedAt: T2,
    history: [...claimed.history, {
      at: T2, from: 'review-passed', to: 'in-progress', cause: 'gate', note: 'carried review withdrawn; new gate started',
      retiredReviews: [{ prRef: 'work:task-1', headSha: HEAD, recordedAt: T0 }],
    }],
  });
  assert.ok(decodeWorkStore({ version: 1, updatedAt: T2, nextSeq: 2, items: [reopened] }));

  const abandoned = clearStaleActiveRun(reopened, () => false);
  for (const branchHeadSha of [NEXT, HEAD]) {
    const observed = reconcile(abandoned, { ...CARRY, branchHeadSha }, T2).item;
    assert.equal(observed.stage, 'in-progress');
    assert.equal(observed.activeRun, undefined);
    assert.deepEqual(observed.history, reopened.history);
  }
});
