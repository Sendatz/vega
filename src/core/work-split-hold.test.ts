import assert from 'node:assert/strict';
import test from 'node:test';
import { makeScopeDecision, scopeTargetKey } from './scope-decision.js';
import {
  applyGate,
  applyLanding,
  applyRepro,
  applyVerdict,
  claimActiveRun,
  createWork,
  decodeWorkStore,
  formatWorkNextText,
  latestScopeDecision,
  needsWorkSplit,
  nextAction,
  reconcile,
  scopeTargetForReview,
  stopWork,
  withScopeReview,
} from './work.js';
import type { GateProof, WorkBinding, WorkItem, WorkObservation } from '../types.js';

const NOW = '2026-12-15T02:00:00.000Z';
const NEXT = '2026-12-15T02:00:01.000Z';
const BINDING: WorkBinding = {
  ownership: 'vega',
  worktreeRoot: '/tmp/task',
  branch: 'task',
  baseRef: 'refs/heads/main',
  baseSha: 'base',
};
const OBSERVATION: WorkObservation = {
  worktreeExists: true,
  branchHeadSha: 'head',
  clean: true,
  remote: { available: false, reason: 'offline' },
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

function splitParent(): WorkItem {
  const created = createWork({ title: 'Task', kind: 'change', ownerId: 'owner', binding: BINDING }, 'task-1', NOW);
  const building = reconcile(created, OBSERVATION, NOW).item;
  const gated = applyGate(building, { passed: true, proof: withScopeReview(PROOF, RECORD) }, NOW);
  const target = scopeTargetForReview(gated);
  if (target === undefined) throw new Error('Expected a scope review target');
  const split = makeScopeDecision(target, scopeTargetKey(target), 'reviewer', 'split', 'separate child contracts');
  return applyVerdict(gated, { decision: 'fail', verifierId: 'reviewer', summary: 'split required', scopeDecision: split }, NOW);
}

test('holds an in-progress parent after an independent split verdict through decoded history', () => {
  const parent = splitParent();
  assert.equal(parent.stage, 'in-progress');
  assert.equal(latestScopeDecision(parent)?.decision, 'split');
  assert.equal(needsWorkSplit(parent), true);

  const restored = decodeWorkStore(JSON.parse(JSON.stringify({ version: 1, updatedAt: NOW, nextSeq: 2, items: [parent] })) as unknown);
  assert.ok(restored);
  const decoded = restored.items[0];
  assert.ok(decoded);
  assert.equal(needsWorkSplit(decoded), true);
});

test('a later unrelated observation does not erase a split hold', () => {
  const parent = splitParent();
  const itemWithObservation = {
    ...parent,
    history: [...parent.history, { at: NEXT, from: 'in-progress' as const, to: 'in-progress' as const, cause: 'observed' as const, note: 'unrelated observation' }],
  };
  assert.equal(needsWorkSplit(itemWithObservation), true);
});

test('malformed details on the latest split decision still hold the parent', () => {
  const malformed = JSON.parse(JSON.stringify(splitParent())) as Record<string, unknown>;
  const history = malformed.history;
  assert.ok(Array.isArray(history));
  const event = history.at(-1);
  assert.ok(event !== null && typeof event === 'object' && !Array.isArray(event));
  const scopeDecision = (event as Record<string, unknown>).scopeDecision;
  assert.ok(scopeDecision !== null && typeof scopeDecision === 'object' && !Array.isArray(scopeDecision));
  (scopeDecision as Record<string, unknown>).reason = '';
  const malformedParent = malformed as unknown as WorkItem;
  assert.equal(latestScopeDecision(malformedParent), undefined);
  assert.equal(needsWorkSplit(malformedParent), true);
});

test('blocks run claims and results for a held parent before changing its decision', () => {
  const parent = splitParent();
  assert.throws(() => claimActiveRun(parent, 'gate', 123, 'token', NEXT, () => true), /split/i);
  assert.throws(() => applyGate(parent, {
    passed: false,
    failure: { headSha: 'head', failing: ['check'], ranAt: NEXT },
  }, NEXT), /split/i);
  assert.throws(() => applyRepro(parent, {
    command: ['npm', 'test'],
    exitCode: 1,
    timedOut: false,
    stdoutDigest: 'stdout',
    stderrDigest: 'stderr',
    baseSha: 'base',
    isolated: true,
    durationMs: 10,
  }, false, NEXT), /split/i);
  assert.equal(parent.reproAttempts, 0);
  assert.equal(latestScopeDecision(parent)?.decision, 'split');
});

test('a failed review without a split remains runnable', () => {
  const created = createWork({ title: 'Task', kind: 'change', ownerId: 'owner', binding: BINDING }, 'task-2', NOW);
  const building = reconcile(created, OBSERVATION, NOW).item;
  const gated = applyGate(building, { passed: true, proof: PROOF }, NOW);
  const failed = applyVerdict(gated, { decision: 'fail', verifierId: 'reviewer', summary: 'fix edge case' }, NOW);
  assert.equal(needsWorkSplit(failed), false);
  assert.doesNotThrow(() => claimActiveRun(failed, 'gate', 123, 'retry', NEXT, () => true));
  assert.doesNotThrow(() => applyGate(failed, { passed: true, proof: { ...PROOF, ranAt: NEXT } }, NEXT));
});

test('next action holds without command or kickoff and asks for separate child contracts', () => {
  const parent = splitParent();
  const next = nextAction(parent, OBSERVATION, { svegaRoot: '/tmp/svega' });
  assert.equal(next.actor, 'none');
  assert.match(next.action, /separate child contracts/i);
  assert.equal(next.command, undefined);
  assert.equal(next.kickoff, undefined);
  const text = formatWorkNextText([next]);
  assert.match(text, /separate child contracts/i);
  assert.doesNotMatch(text, /run-checks|reproduce|kickoff/i);
});

test('stopped and merged tasks keep terminal behavior after a split', () => {
  const stopped = stopWork(splitParent(), 'user-requested-stop', 'operator stopped', NEXT);
  assert.equal(needsWorkSplit(stopped), false);
  assert.equal(nextAction(stopped, OBSERVATION, { svegaRoot: '/tmp/svega' }).action, 'stopped (user-requested-stop)');

  const created = createWork({ title: 'Task', kind: 'change', ownerId: 'owner', binding: BINDING }, 'task-3', NOW);
  const building = reconcile(created, OBSERVATION, NOW).item;
  const gated = applyGate(building, { passed: true, proof: PROOF }, NOW);
  const reviewed = applyVerdict(gated, {
    decision: 'pass', prRef: 'work:task-3', verifierId: 'reviewer', headSha: 'head', patchId: 'patch', recordedAt: NOW,
  }, NOW);
  const merged = applyLanding(reviewed, { prNumber: 12, mode: 'full', mergedAt: NOW }, NEXT);
  assert.equal(needsWorkSplit(merged), false);
  assert.equal(nextAction(merged, OBSERVATION, { svegaRoot: '/tmp/svega' }).stage, 'merged');
});
