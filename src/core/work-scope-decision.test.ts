import assert from 'node:assert/strict';
import test from 'node:test';
import { makeScopeDecision, scopeTargetKey, type ScopeDecision } from './scope-decision.js';
import { applyGate, applyLanding, applyVerdict, createWork, decodeWorkStore, latestScopeDecision, reconcile, reviewScopeAllowsLanding, scopeTargetForReview, validateReviewScope, withScopeReview } from './work.js';
import type { GateProof, WorkBinding, WorkItem, WorkObservation } from '../types.js';

const NOW = '2026-12-15T02:00:00.000Z';
const BINDING: WorkBinding = { ownership: 'vega', worktreeRoot: '/tmp/task', branch: 'task', baseRef: 'refs/heads/main', baseSha: 'base' };
const PROOF: GateProof = { headSha: 'head', treeSha: 'tree', baseSha: 'base', policyHash: 'policy', summary: 'passed', checks: [], ranAt: NOW };
const RECORD = { baseSha: 'base', headSha: 'head', policyHash: 'policy', maxDiffLines: 10, changedLineCount: 11 };
const OBSERVATION: WorkObservation = { worktreeExists: true, branchHeadSha: 'head', clean: true, remote: { available: false, reason: 'offline' } };
const INPUT = { decision: 'pass' as const, prRef: 'work:task-1', verifierId: ' reviewer ', headSha: 'head', patchId: 'patch', recordedAt: NOW };
function gated(): Extract<WorkItem, { readonly stage: 'checks-passed' }> {
  const created = createWork({ title: 'Task', kind: 'change', ownerId: 'owner', binding: BINDING }, 'task-1', NOW);
  const building = reconcile(created, OBSERVATION, NOW).item;
  const item = applyGate(building, { passed: true, proof: withScopeReview(PROOF, RECORD) }, NOW);
  assert.equal(item.stage, 'checks-passed');
  if (item.stage !== 'checks-passed') throw new Error('Expected checks-passed item');
  return item;
}
function decision(item: WorkItem, action: 'approve' | 'split' = 'approve'): ScopeDecision {
  const target = scopeTargetForReview(item);
  assert.ok(target);
  return makeScopeDecision(target, scopeTargetKey(target), 'reviewer', action, 'reviewed scope');
}

test('over-budget pass requires exact independent approval and persists a copy', () => {
  const item = gated();
  assert.ok(scopeTargetForReview(item));
  assert.equal(validateReviewScope(item, INPUT), false);
  const approval = decision(item);
  assert.equal(validateReviewScope(item, { ...INPUT, scopeDecision: approval }), true);
  const reviewed = applyVerdict(item, { ...INPUT, verifierId: 'reviewer', scopeDecision: approval }, NOW);
  assert.equal(reviewed.stage, 'review-passed');
  if (reviewed.stage !== 'review-passed') return;
  assert.equal(reviewScopeAllowsLanding(reviewed), true);
  assert.equal(reviewScopeAllowsLanding({
    ...reviewed,
    verdict: { ...reviewed.verdict, headSha: 'new-head' },
  }), false);
  assert.deepEqual(latestScopeDecision(reviewed), approval);
  assert.notEqual(latestScopeDecision(reviewed), approval);
  const restored = decodeWorkStore(JSON.parse(JSON.stringify({ version: 1, updatedAt: NOW, nextSeq: 2, items: [reviewed] })) as unknown);
  assert.ok(restored);
  const restoredItem = restored.items[0];
  assert.ok(restoredItem);
  assert.deepEqual(latestScopeDecision(restoredItem), approval);
  const corrupt = JSON.parse(JSON.stringify({ version: 1, updatedAt: NOW, nextSeq: 2, items: [reviewed] })) as { items: Array<{ history: Array<{ scopeDecision?: { target: { taskId: string } } }> }> };
  const lastEvent = corrupt.items[0]?.history.at(-1);
  assert.ok(lastEvent?.scopeDecision);
  lastEvent.scopeDecision.target.taskId = 'task-99';
  assert.equal(decodeWorkStore(corrupt), undefined);
  assert.equal(reviewScopeAllowsLanding({ ...reviewed, gate: { ...reviewed.gate, headSha: 'new-head' } }), false);
});

test('scope approval rejects every stale target field and self or wrong reviewer', () => {
  const item = gated();
  const approval = decision(item);
  for (const gate of [
    { ...item.gate, headSha: 'new-head' }, { ...item.gate, baseSha: 'new-base' },
    { ...item.gate, policyHash: 'new-policy' }, { ...item.gate, ranAt: '2026-12-15T02:00:01.000Z' },
    { ...item.gate, scopeReview: { ...RECORD, changedLineCount: 12 } },
    { ...item.gate, scopeReview: { ...RECORD, maxDiffLines: 9 } },
  ]) assert.equal(validateReviewScope({ ...item, gate }, { ...INPUT, verifierId: 'reviewer', scopeDecision: approval }), false);
  assert.equal(validateReviewScope(item, { ...INPUT, verifierId: ' reviewer ', scopeDecision: decision(item, 'approve') }), true);
  assert.equal(validateReviewScope(item, { ...INPUT, verifierId: 'owner', scopeDecision: approval }), false);
  assert.equal(validateReviewScope({ ...item, ownerId: 'other-owner' }, { ...INPUT, verifierId: 'reviewer', scopeDecision: approval }), false);
  assert.equal(validateReviewScope(item, { ...INPUT, verifierId: 'other-reviewer', scopeDecision: approval }), false);
  assert.equal(validateReviewScope(item, { ...INPUT, verifierId: 'reviewer', scopeDecision: { ...approval, reason: ' ' } }), false);
  const rerun = applyGate(item, { passed: true, proof: { ...item.gate, ranAt: '2026-12-15T02:00:01.000Z' } }, '2026-12-15T02:00:01.000Z');
  assert.equal(validateReviewScope(rerun, { ...INPUT, verifierId: 'reviewer', scopeDecision: approval }), false);
});

test('split is allowed only with fail, fail remains possible without decision, and third fail is recorded', () => {
  const item = gated();
  const split = decision(item, 'split');
  const failed = applyVerdict(item, { decision: 'fail', verifierId: 'reviewer', summary: 'split', scopeDecision: split }, NOW);
  assert.equal(latestScopeDecision(failed)?.decision, 'split');
  assert.throws(() => applyVerdict(item, { ...INPUT, verifierId: 'reviewer', scopeDecision: split }, NOW), /scope/i);
  let current: WorkItem = item;
  for (let index = 0; index < 2; index++) {
    current = applyVerdict(current, { decision: 'fail', verifierId: 'reviewer', summary: 'failed' }, NOW);
    const proof = index === 1 ? withScopeReview(PROOF, RECORD) : PROOF;
    current = applyGate(current, { passed: true, proof }, NOW);
  }
  const finalSplit = decision(current, 'split');
  const stopped = applyVerdict(current, { decision: 'fail', verifierId: 'reviewer', summary: 'third', scopeDecision: finalSplit }, NOW);
  assert.equal(stopped.stage, 'stopped');
  assert.equal(latestScopeDecision(stopped)?.decision, 'split');
});

test('under-budget and legacy reviews reject extraneous scope decisions; old event history stays readable', () => {
  const item = gated();
  const small = reconcile(createWork({ title: 'Small', kind: 'change', ownerId: 'owner', binding: BINDING }, 'task-2', NOW), OBSERVATION, NOW).item;
  const underBudget = applyGate(small, { passed: true, proof: PROOF }, NOW);
  assert.equal(validateReviewScope(underBudget, { ...INPUT, scopeDecision: decision(item) }), false);
  assert.equal(validateReviewScope(item, { ...INPUT, scopeDecision: { ...decision(item), verifierId: 'other' } }), false);
  const reviewedLegacy = applyVerdict(underBudget, INPUT, NOW);
  const legacy = { ...reviewedLegacy, history: reviewedLegacy.history.map(({ scopeDecision: _decision, ...event }) => event) };
  assert.equal(reviewScopeAllowsLanding(legacy as WorkItem), true);
  assert.equal(latestScopeDecision(legacy as WorkItem), undefined);
  const approved = applyVerdict(item, { ...INPUT, verifierId: 'reviewer', scopeDecision: decision(item) }, NOW);
  assert.equal(approved.stage, 'review-passed');
  if (approved.stage !== 'review-passed') return;
  const missing = { ...approved, history: approved.history.map(({ scopeDecision: _decision, ...event }) => event) };
  assert.equal(reviewScopeAllowsLanding(missing as WorkItem), false);
  const merged = applyLanding(approved, { prNumber: 12, mode: 'full', mergedAt: NOW }, NOW);
  const oldMerged = { ...merged, history: merged.history.map(({ scopeDecision: _decision, ...event }) => event) };
  assert.ok(decodeWorkStore({ version: 1, updatedAt: NOW, nextSeq: 2, items: [oldMerged] }));
});

test('reconcile invalidates scoped approval before carrying a verdict to another head', () => {
  const item = gated();
  const reviewed = applyVerdict(item, { ...INPUT, verifierId: 'reviewer', scopeDecision: decision(item) }, NOW);
  assert.equal(reviewed.stage, 'review-passed');
  if (reviewed.stage !== 'review-passed') return;
  const observed = reconcile(reviewed, {
    ...OBSERVATION,
    branchHeadSha: 'next-head',
    verdictValid: { valid: true, carriedByPatchId: true, reason: 'identical patch' },
  }, NOW);
  assert.equal(observed.item.stage, 'in-progress');
  assert.equal(observed.item.rebases, reviewed.rebases);
  assert.deepEqual(observed.changes.map(({ to }) => to), ['in-progress']);
  assert.equal(latestScopeDecision(observed.item)?.target.headSha, 'head');
  const repeated = reconcile(observed.item, {
    ...OBSERVATION,
    branchHeadSha: 'next-head',
    verdictValid: { valid: true, carriedByPatchId: true, reason: 'identical patch' },
  }, NOW);
  assert.equal(repeated.item.stage, 'in-progress');
  assert.equal(repeated.item.rebases, reviewed.rebases);
});

test('scoped review without approval is invalidated; legacy review carry and observed merges remain valid', () => {
  const item = gated();
  const reviewed = applyVerdict(item, { ...INPUT, verifierId: 'reviewer', scopeDecision: decision(item) }, NOW);
  assert.equal(reviewed.stage, 'review-passed');
  if (reviewed.stage !== 'review-passed') return;
  const missingDecision = {
    ...reviewed,
    history: reviewed.history.map(({ scopeDecision: _decision, ...event }) => event),
  } as WorkItem;
  assert.equal(reconcile(missingDecision, OBSERVATION, NOW).item.stage, 'in-progress');

  const legacyBuilding = reconcile(
    createWork({ title: 'Legacy', kind: 'change', ownerId: 'owner', binding: BINDING }, 'task-3', NOW),
    OBSERVATION,
    NOW,
  ).item;
  const legacy = applyGate(legacyBuilding, { passed: true, proof: PROOF }, NOW);
  const legacyReview = applyVerdict(legacy, { ...INPUT, prRef: 'work:task-3' }, NOW);
  assert.equal(legacyReview.stage, 'review-passed');
  if (legacyReview.stage !== 'review-passed') return;
  const carried = reconcile(legacyReview, {
    ...OBSERVATION,
    branchHeadSha: 'next-head',
    verdictValid: { valid: true, carriedByPatchId: true, reason: 'identical patch' },
  }, NOW);
  assert.equal(carried.item.stage, 'review-passed');
  assert.equal(carried.item.rebases, legacyReview.rebases + 1);
  assert.equal(carried.item.verdict.headSha, 'next-head');

  const merged = reconcile(missingDecision, {
    ...OBSERVATION,
    remote: {
      available: true,
      pr: { number: 12, state: 'merged', headSha: 'head', ci: 'passing', mergedAt: NOW },
    },
  }, NOW);
  assert.equal(merged.item.stage, 'merged');
});

test('fresh gate and matching approval recover a stale scoped review', () => {
  const item = gated();
  const reviewed = applyVerdict(item, { ...INPUT, verifierId: 'reviewer', scopeDecision: decision(item) }, NOW);
  assert.equal(reviewed.stage, 'review-passed');
  if (reviewed.stage !== 'review-passed') return;
  const stale = reconcile(reviewed, { ...OBSERVATION, branchHeadSha: 'next-head' }, NOW).item;
  assert.equal(stale.stage, 'in-progress');
  const proof = withScopeReview({ ...PROOF, headSha: 'next-head', ranAt: '2026-12-15T03:00:00.000Z' }, {
    ...RECORD,
    headSha: 'next-head',
  });
  const freshGate = applyGate(stale, { passed: true, proof }, '2026-12-15T03:00:00.000Z');
  assert.equal(freshGate.stage, 'checks-passed');
  if (freshGate.stage !== 'checks-passed') return;
  const freshApproval = decision(freshGate);
  const recovered = applyVerdict(freshGate, {
    ...INPUT,
    verifierId: 'reviewer',
    headSha: 'next-head',
    recordedAt: '2026-12-15T03:00:00.000Z',
    scopeDecision: freshApproval,
  }, '2026-12-15T03:00:00.000Z');
  assert.equal(recovered.stage, 'review-passed');
  assert.equal(reviewScopeAllowsLanding(recovered), true);
});
