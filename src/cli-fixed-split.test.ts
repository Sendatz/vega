import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { projectSplitNextAction, runTaskSplit, type SplitCliArgs, type TaskSplitPorts } from './cli-task-split.js';
import { makeScopeDecision, scopeTargetKey } from './core/scope-decision.js';
import {
  applyGate, applyRepro, applyVerdict, createWork, decodeWorkStore, needsWorkSplit, nextAction, reconcile,
  scopeTargetForReview, stopWork, withScopeReview, type ReproRun,
} from './core/work.js';
import type { FixedTestPair, FixedTestResult, GateProof, WorkObservation, WorkStore } from './types.js';

const NOW = '2026-01-01T00:00:00.000Z';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const SEEN: WorkObservation = {
  worktreeExists: true, branchHeadSha: HEAD, clean: true, remote: { available: false, reason: 'offline' },
};
const REPLAN = /task-1 has registered fixed tests and cannot be split\. Commit its current work on fixed, stop task-1, then create separate tasks, each with its own test pair\./;

function result(role: string, source: string, output: string, failed: readonly string[]): FixedTestResult {
  return {
    path: resolve('fixed', `${role}.cjs`), sourceDigest: source.repeat(64), names: [`${role} case`], failed,
    exitCode: failed.length > 0 ? 1 : 0, stdoutDigest: output.repeat(64), stderrDigest: 'd'.repeat(64),
  };
}

function pair(stage: 'base' | 'head'): FixedTestPair {
  return {
    existing: result('existing', 'a', stage === 'base' ? 'c' : 'e', []),
    requirement: result('requirement', 'b', 'f', stage === 'base' ? ['requirement case'] : []),
  };
}

function heldStore(fixed: boolean): WorkStore {
  const run: ReproRun = {
    command: ['node', '--test', resolve('fixed', 'existing.cjs')], exitCode: 0, timedOut: false,
    stdoutDigest: 'c'.repeat(64), stderrDigest: 'd'.repeat(64), baseSha: BASE, isolated: true, durationMs: 1,
    ...(fixed ? { fixedTests: pair('base') } : {}),
  };
  const proof: GateProof = {
    headSha: HEAD, treeSha: 'tree', baseSha: BASE, policyHash: 'policy', summary: 'passed', checks: [], ranAt: NOW,
    reproRerun: { exitCode: 0, stdoutDigest: 'e'.repeat(64), stderrDigest: 'd'.repeat(64) },
    ...(fixed ? { fixedTests: pair('head') } : {}),
  };
  const binding = { ownership: 'vega', worktreeRoot: '/tmp/fixed', branch: 'fixed', baseRef: 'main', baseSha: BASE } as const;
  const created = createWork({ title: 'Fixed', kind: 'change', ownerId: 'owner', binding }, 'task-1', NOW);
  const building = reconcile(applyRepro(created, run, true, NOW), SEEN, NOW).item;
  const gated = applyGate(building, {
    passed: true,
    proof: withScopeReview(proof, { baseSha: BASE, headSha: HEAD, policyHash: 'policy', maxDiffLines: 10, changedLineCount: 11 }),
  }, NOW);
  const target = scopeTargetForReview(gated);
  assert.ok(target);
  const scopeDecision = makeScopeDecision(target, scopeTargetKey(target), 'reviewer', 'split', 'separate contracts');
  const parent = applyVerdict(gated, { decision: 'fail', verifierId: 'reviewer', summary: 'split', scopeDecision }, NOW);
  const store = decodeWorkStore({ version: 1, updatedAt: NOW, nextSeq: 2, items: [parent] });
  assert.ok(store);
  return store;
}

function projected(store: WorkStore) {
  const item = store.items[0];
  assert.ok(item);
  assert.equal(needsWorkSplit(item), true);
  return projectSplitNextAction(store, item, nextAction(item, SEEN, { svegaRoot: '/tmp/svega' }));
}

function attempt(store: WorkStore) {
  const calls: string[] = [];
  const args: SplitCliArgs = {
    cwd: '/tmp', positionals: ['split', 'task-1'], commandArgs: [], flag: () => false,
    value: (name) => name === 'children' ? '-' : name === 'base' ? 'main' : undefined,
    readStdin: async () => JSON.stringify(['one', 'two'].map((title) => ({ title, expectedResult: title }))),
    print: () => { calls.push('print'); },
  };
  const ports: TaskSplitPorts = {
    storePath: '/tmp/unused/work.json',
    reconcileTarget: async () => store,
    resolveBase: async (baseRef) => { calls.push('base'); return { baseRef, baseSha: BASE }; },
    resolveExternalBinding: async () => { calls.push('external'); throw new Error('external reached'); },
    createWorktree: async () => { calls.push('worktree'); throw new Error('allocation reached'); },
    removeWorktree: async () => { calls.push('remove'); },
  };
  return { calls, run: () => runTaskSplit(args, ports) };
}

test('a held fixed-test parent explains how to replan while an ordinary parent keeps the split command', () => {
  const held = projected(heldStore(true));
  assert.equal(held.actor, 'none');
  assert.equal(held.stage, 'in-progress');
  assert.match(held.action, REPLAN);
  assert.equal(held.command, undefined);
  assert.equal(held.kickoff, undefined);
  assert.equal(projected(heldStore(false)).command, 'svega task split task-1 --children <file|->');
});

test('a fixed-test split stops before base resolution or allocation while an ordinary split reaches allocation', async () => {
  const fixed = attempt(heldStore(true));
  await assert.rejects(fixed.run, REPLAN);
  assert.deepEqual(fixed.calls, []);
  const ordinary = attempt(heldStore(false));
  await assert.rejects(ordinary.run, /allocation reached/);
  assert.deepEqual(ordinary.calls, ['base', 'worktree']);
});

test('a stopped fixed-test parent gets the inactive-stage error instead of advice to stop itself', async () => {
  const held = heldStore(true);
  const items = held.items.map((item) => stopWork(item, 'user-requested-stop', 'replanned', NOW));
  const store = decodeWorkStore(JSON.parse(JSON.stringify({ ...held, items })));
  assert.ok(store);
  const stopped = attempt(store);
  await assert.rejects(stopped.run, /^Error: Cannot split task-1 in stage stopped\.$/);
  assert.deepEqual(stopped.calls, []);
});
