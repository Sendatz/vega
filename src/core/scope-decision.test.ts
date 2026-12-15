import assert from 'node:assert/strict';
import test from 'node:test';
import { makeScopeDecision, scopeDecisionApplies, scopeTargetKey, type ScopeTarget } from './scope-decision.js';

const TARGET: ScopeTarget = {
  taskId: 'task-7',
  ownerId: 'owner-1',
  baseSha: 'base',
  headSha: 'head',
  policyHash: 'policy',
  maxDiffLines: 10,
  changedLineCount: 11,
  ranAt: '2026-12-15T02:00:00.000Z',
};

test('approve and split decisions apply after JSON round trip', () => {
  for (const decision of ['approve', 'split']) {
    const made = makeScopeDecision(TARGET, scopeTargetKey(TARGET), ' reviewer ', decision, ' split the task ');
    assert.equal(made.verifierId, 'reviewer');
    assert.equal(made.reason, 'split the task');
    assert.deepEqual(JSON.parse(JSON.stringify(made)), made);
    assert.equal(scopeDecisionApplies(JSON.parse(JSON.stringify(made)), TARGET), true);
  }
});

test('key ignores target property insertion order', () => {
  assert.equal(scopeTargetKey(TARGET), scopeTargetKey({
    ranAt: TARGET.ranAt,
    changedLineCount: TARGET.changedLineCount,
    maxDiffLines: TARGET.maxDiffLines,
    policyHash: TARGET.policyHash,
    headSha: TARGET.headSha,
    baseSha: TARGET.baseSha,
    ownerId: TARGET.ownerId,
    taskId: TARGET.taskId,
  }));
});

test('every target field participates in the key', () => {
  const changed: readonly ScopeTarget[] = [
    { ...TARGET, taskId: 'task-8' },
    { ...TARGET, ownerId: 'owner-2' },
    { ...TARGET, baseSha: 'base-2' },
    { ...TARGET, headSha: 'head-2' },
    { ...TARGET, policyHash: 'policy-2' },
    { ...TARGET, maxDiffLines: 9 },
    { ...TARGET, maxDiffLines: 12, changedLineCount: 13 },
    { ...TARGET, changedLineCount: 12 },
    { ...TARGET, ranAt: '2026-12-15T02:00:01.000Z' },
  ];
  for (const target of changed) assert.notEqual(scopeTargetKey(target), scopeTargetKey(TARGET));
});

test('decisions reject stale target replay including owner, measurement, time and policy', () => {
  const decision = makeScopeDecision(TARGET, scopeTargetKey(TARGET), 'reviewer', 'approve', 'within expected scope');
  for (const target of [
    { ...TARGET, taskId: 'task-8' },
    { ...TARGET, ownerId: 'owner-2' },
    { ...TARGET, baseSha: 'base-2' },
    { ...TARGET, headSha: 'head-2' },
    { ...TARGET, policyHash: 'policy-2' },
    { ...TARGET, maxDiffLines: 9 },
    { ...TARGET, maxDiffLines: 12 },
    { ...TARGET, changedLineCount: 12 },
    { ...TARGET, ranAt: '2026-12-15T02:00:01.000Z' },
  ]) assert.equal(scopeDecisionApplies(decision, target), false);
});

test('factory copies only target fields and does not alias or mutate inputs', () => {
  const target = { ...TARGET, extra: 'discard' };
  const decision = makeScopeDecision(target, scopeTargetKey(target), ' reviewer ', 'approve', ' reason ');
  assert.deepEqual(Object.keys(decision).sort(), ['decision', 'reason', 'target', 'verifierId']);
  assert.deepEqual(Object.keys(decision.target).sort(), [
    'baseSha', 'changedLineCount', 'headSha', 'maxDiffLines', 'ownerId', 'policyHash', 'ranAt', 'taskId',
  ]);
  assert.notEqual(decision.target, target);
  assert.equal('extra' in decision.target, false);
  target.taskId = 'changed';
  assert.equal(decision.target.taskId, TARGET.taskId);
  assert.equal(decision.verifierId, 'reviewer');
});

test('factory rejects mismatch, invalid text, self review and unsupported decisions', () => {
  assert.throws(() => makeScopeDecision(TARGET, 'wrong', 'reviewer', 'approve', 'reason'));
  assert.throws(() => makeScopeDecision(TARGET, scopeTargetKey(TARGET), ' ', 'approve', 'reason'));
  assert.throws(() => makeScopeDecision(TARGET, scopeTargetKey(TARGET), ' owner-1 ', 'approve', 'reason'));
  assert.throws(() => makeScopeDecision(TARGET, scopeTargetKey(TARGET), 'reviewer', 'approve', ' '));
  assert.throws(() => makeScopeDecision(TARGET, scopeTargetKey(TARGET), 'reviewer', 'ignore', 'reason'));
});

test('predicate rejects malformed records and invalid target data', () => {
  const valid = makeScopeDecision(TARGET, scopeTargetKey(TARGET), 'reviewer', 'split', 'split task');
  for (const value of [null, [], {}, { ...valid, verifierId: ' ' }, { ...valid, reason: '' }, { ...valid, decision: 'ignore' },
    { ...valid, target: { ...TARGET, ownerId: 'owner-2' } },
    { ...valid, target: { ...TARGET, changedLineCount: 10 } },
    { ...valid, target: { ...TARGET, ranAt: '2026-02-30T00:00:00.000Z' } },
    { ...valid, target: { ...TARGET, maxDiffLines: Number.MAX_SAFE_INTEGER + 1 } },
    { ...valid, target: Object.assign(Object.create({ taskId: TARGET.taskId }), { ...TARGET }) },
  ]) assert.equal(scopeDecisionApplies(value, TARGET), false);
  assert.throws(() => scopeTargetKey({ ...TARGET, ranAt: 'not-a-date' }));
  assert.throws(() => scopeTargetKey({ ...TARGET, changedLineCount: 10 }));
});
