import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import type { FixedTestPair, FixedTestResult, GateProof, ReproProof, WorkItem, WorkKind } from '../types.js';
import { makeScopeDecision, scopeTargetKey } from './scope-decision.js';
import { splitWork } from './work-split.js';
import {
  applyGate, applyLanding, applyRepro, applyVerdict, createWork, decodeWorkStore, reconcile, scopeTargetForReview, stopWork, withScopeReview,
} from './work.js';
import type { NewWork, ReproRun } from './work.js';

const NOW = '2026-01-01T00:00:00.000Z';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const BINDING = { ownership: 'vega', worktreeRoot: '/tmp/fixed', branch: 'fixed', baseRef: 'main', baseSha: BASE } as const;

function result(role: string, source: string, output: string, failed: readonly string[]): FixedTestResult {
  return {
    path: resolve('fixed', `${role}.cjs`), sourceDigest: source.repeat(64), names: [`${role} case`], failed,
    exitCode: failed.length > 0 ? 1 : 0, stdoutDigest: output.repeat(64), stderrDigest: 'd'.repeat(64),
  };
}

function pair(stage: 'base' | 'head', source = 'b'): FixedTestPair {
  return {
    existing: result('existing', 'a', stage === 'base' ? 'c' : 'e', []),
    requirement: result('requirement', source, 'f', stage === 'base' ? ['requirement case'] : []),
  };
}

const RUN: ReproRun = {
  command: ['node', '--test', resolve('fixed', 'existing.cjs')], exitCode: 0, timedOut: false,
  stdoutDigest: 'c'.repeat(64), stderrDigest: 'd'.repeat(64), baseSha: BASE, isolated: true, durationMs: 1,
};
const FIXED: ReproRun = { ...RUN, fixedTests: pair('base') };
const ORDINARY: GateProof = {
  headSha: HEAD, treeSha: 'tree', baseSha: BASE, policyHash: 'policy', summary: 'passed', checks: [], ranAt: NOW,
  reproRerun: { exitCode: 0, stdoutDigest: 'e'.repeat(64), stderrDigest: 'd'.repeat(64) },
};
const PROOF: GateProof = { ...ORDINARY, fixedTests: pair('head') };

function work(kind: WorkKind = 'change'): WorkItem {
  return createWork({ title: 'Fixed', kind, ownerId: 'owner', binding: BINDING }, 'task-1', NOW);
}

function building(run: ReproRun): WorkItem {
  const seen = { worktreeExists: true, branchHeadSha: HEAD, clean: true, remote: { available: false, reason: 'offline' } } as const;
  return reconcile(applyRepro(work(), run, true, NOW), seen, NOW).item;
}

function checked(run: ReproRun, proof: GateProof) {
  const item = applyGate(building(run), { passed: true, proof }, NOW);
  assert.ok(item.stage === 'checks-passed');
  return item;
}

function recorded(item: WorkItem): ReproProof {
  const repro = 'repro' in item ? item.repro : undefined;
  assert.ok(repro);
  return repro;
}

function withoutPair(item: WorkItem): WorkItem {
  const { fixedTests: _pair, ...repro } = recorded(item);
  return { ...item, repro } as WorkItem;
}

function reload(item: unknown): WorkItem | undefined {
  const store = { version: 1, updatedAt: NOW, nextSeq: 2, items: [item] };
  return decodeWorkStore(JSON.parse(JSON.stringify(store)))?.items[0];
}

test('registered fixed tests survive every transition and a repeated check', () => {
  const bound = applyRepro(work(), FIXED, true, NOW);
  const started = building(FIXED);
  const failed = applyGate(started, { passed: false, failure: { headSha: HEAD, failing: ['tsc: failed'], ranAt: NOW } }, NOW);
  const passed = applyGate(failed, { passed: true, proof: PROOF }, NOW);
  const repeated = applyGate(passed, { passed: true, proof: PROOF }, NOW);
  const reviewed = applyVerdict(repeated, {
    decision: 'pass', prRef: 'work:task-1', verifierId: 'reviewer', headSha: HEAD, patchId: 'patch', recordedAt: NOW,
  }, NOW);
  const merged = applyLanding(reviewed, { prNumber: 1, mode: 'full', source: 'github', mergedAt: NOW }, NOW);
  for (const item of [bound, started, failed, passed, repeated, reviewed, merged]) {
    assert.deepEqual(recorded(item).fixedTests, pair('base'), item.stage);
    assert.deepEqual(reload(item), item, item.stage);
  }
  const stopped = stopWork(passed, 'user-requested-stop', 'done', NOW);
  assert.deepEqual(reload(stopped), stopped);
});

test('fixed tests register only from one valid isolated result on the assigned base', () => {
  const runs: readonly ReproRun[] = [
    { ...FIXED, isolated: false },
    { ...FIXED, baseSha: HEAD },
    { ...FIXED, exitCode: 1 },
    { ...FIXED, stdoutDigest: '1'.repeat(64) },
    { ...FIXED, stderrDigest: '1'.repeat(64) },
    ...[pair('head'), null, undefined, {}].map((value: unknown) => ({ ...RUN, fixedTests: value as FixedTestPair })),
  ];
  for (const run of runs) assert.throws(() => applyRepro(work(), run, true, NOW), /Cannot register fixed tests/);
  assert.throws(() => applyRepro(work('bug'), FIXED, true, NOW), /Cannot register fixed tests/);
  assert.throws(() => applyRepro(applyRepro(work(), RUN, true, NOW), FIXED, true, NOW), /Cannot register fixed tests/);
});

test('a registered pair cannot be replaced by any later base command', () => {
  const bound = applyRepro(work(), FIXED, true, NOW);
  for (const item of [bound, withoutPair(bound)]) {
    for (const run of [RUN, FIXED, { ...FIXED, fixedTests: pair('base', '9') }]) {
      assert.throws(() => applyRepro(item, run, true, NOW), /already registered/);
    }
  }
});

test('the work store refuses lost, altered or unmatched fixed test evidence', () => {
  const passed = checked(FIXED, PROOF);
  const repro = recorded(passed);
  const plainHistory = passed.history.map((event) => event.cause === 'repro' ? { ...event, note: 'pass' } : event);
  const { reproRerun: _rerun, ...withoutRerun } = PROOF;
  const broken: readonly unknown[] = [
    withoutPair(passed),
    { ...passed, repro: undefined },
    { ...passed, history: plainHistory },
    { ...passed, history: [...passed.history, ...passed.history] },
    { ...passed, kind: 'bug' },
    { ...passed, repro: { ...repro, fixedTests: pair('head') } },
    { ...passed, repro: { ...repro, isolated: false } },
    { ...passed, repro: { ...repro, expectation: 'fail' } },
    { ...passed, repro: { ...repro, baseSha: HEAD } },
    { ...passed, gate: ORDINARY },
    { ...passed, gate: withoutRerun },
    { ...passed, gate: { ...PROOF, fixedTests: pair('base') } },
    { ...passed, gate: { ...PROOF, fixedTests: pair('head', '9') } },
    { ...passed, gate: { ...PROOF, reproRerun: { ...ORDINARY.reproRerun, stdoutDigest: '1'.repeat(64) } } },
    { ...checked(RUN, ORDINARY), gate: PROOF },
  ];
  assert.ok(reload(passed));
  for (const [index, item] of broken.entries()) assert.equal(reload(item), undefined, `row ${index}`);
});

test('a gate needs the registered pair and ordinary tasks stay unchanged', () => {
  const started = building(FIXED);
  const rejected: readonly (readonly [WorkItem, GateProof])[] = [
    [started, ORDINARY],
    [started, { ...PROOF, fixedTests: pair('base') }],
    [started, { ...PROOF, fixedTests: pair('head', '9') }],
    [withoutPair(started), ORDINARY],
    [building(RUN), PROOF],
  ];
  for (const [item, proof] of rejected) {
    assert.throws(() => applyGate(item, { passed: true, proof }, NOW), /do not match its registered fixed tests/);
  }
  const ordinary = checked(RUN, ORDINARY);
  assert.equal(Object.hasOwn(recorded(ordinary), 'fixedTests'), false);
  assert.deepEqual(reload(ordinary), ordinary);
});

test('a parent with registered fixed tests cannot be split', () => {
  const children: readonly NewWork[] = ['one', 'two'].map((name) => ({
    title: name, kind: 'change', contract: name, ownerId: name,
    binding: { ...BINDING, worktreeRoot: `/tmp/${name}`, branch: name },
  }));
  const split = (run: ReproRun, proof: GateProof) => {
    const gated = checked(run, withScopeReview(proof, {
      baseSha: BASE, headSha: HEAD, policyHash: 'policy', maxDiffLines: 10, changedLineCount: 11,
    }));
    const target = scopeTargetForReview(gated);
    assert.ok(target);
    const scopeDecision = makeScopeDecision(target, scopeTargetKey(target), 'reviewer', 'split', 'separate contracts');
    const parent = applyVerdict(gated, { decision: 'fail', verifierId: 'reviewer', summary: 'split', scopeDecision }, NOW);
    return splitWork({ version: 1, updatedAt: NOW, nextSeq: 2, items: [parent] }, 'task-1', HEAD, children, NOW);
  };
  assert.deepEqual(split(RUN, ORDINARY).childIds, ['task-2', 'task-3']);
  assert.throws(() => split(FIXED, PROOF), /cannot be split/);
});
