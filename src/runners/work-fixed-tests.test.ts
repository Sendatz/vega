import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { reproProofGap, type ReproRerun } from '../core/repro-proof.js';
import { applyGate, applyRepro, createWork, reconcile, type ReproRun } from '../core/work.js';
import type { FixedTestPair, FixedTestResult, GateReport, WorkItem } from '../types.js';
import { runWorkGate, type RunWorkGateOptions } from './work.js';

const NOW = '2026-01-01T00:00:00.000Z';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const LATER_BASE = 'd'.repeat(40);
const REPORT: GateReport = {
  stack: 'generic', worktreeRoot: '/tmp/fixed', baseSha: BASE, status: 'pass', totalDurationMs: 1, checks: [],
};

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
const HEAD_RUN: ReproRun = { ...RUN, stdoutDigest: 'e'.repeat(64) };
const FIXED_HEAD: ReproRun = { ...HEAD_RUN, fixedTests: pair('head') };

function work(): WorkItem {
  return createWork({
    title: 'Fixed', kind: 'change', ownerId: 'owner',
    binding: { ownership: 'vega', worktreeRoot: '/tmp/fixed', branch: 'fixed', baseRef: 'main', baseSha: BASE },
  }, 'task-1', NOW);
}

const ordinary = applyRepro(work(), RUN, true, NOW);
const bound = applyRepro(work(), { ...RUN, fixedTests: pair('base') }, true, NOW);

function rerun(run: ReproRun): ReproRerun {
  return { run, execution: { status: 'success' }, stdoutTruncated: false, stderrTruncated: false };
}

function gate(item: WorkItem, run?: ReproRun, overrides: Partial<RunWorkGateOptions> = {}) {
  return runWorkGate({
    item, headSha: HEAD, baseSha: BASE, policyHash: '1'.repeat(64), now: NOW,
    snapshot: async () => 'c'.repeat(40), check: async () => REPORT,
    ...(run === undefined ? {} : { rerunRepro: async () => rerun(run) }),
    ...overrides,
  });
}

async function failing(item: WorkItem, run?: ReproRun): Promise<readonly string[]> {
  const outcome = await gate(item, run);
  return outcome.passed ? [] : outcome.failure.failing;
}

test('a matching head pair passes, is recorded and stays valid on a later base', async () => {
  const seen = { worktreeExists: true, branchHeadSha: HEAD, clean: true, remote: { available: false, reason: 'offline' } } as const;
  let item = reconcile(bound, seen, NOW).item;
  const first = await gate(item, FIXED_HEAD);
  const second = await gate(item, { ...FIXED_HEAD, baseSha: LATER_BASE }, { baseSha: LATER_BASE, recordedBaseIsAncestor: true });
  for (const outcome of [first, second]) {
    assert.ok(outcome.passed);
    assert.deepEqual(outcome.proof.fixedTests, pair('head'));
    item = applyGate(item, outcome, NOW);
    assert.equal(item.stage, 'checks-passed');
  }
});

test('missing, invalid and replaced head pairs fail the gate and the shared proof check', async () => {
  const recorded = 'repro' in bound ? bound.repro : undefined;
  assert.ok(recorded);
  const runs: readonly ReproRun[] = [
    HEAD_RUN,
    { ...FIXED_HEAD, stdoutDigest: '1'.repeat(64) },
    ...[pair('base'), pair('head', '9'), null, {}].map((value: unknown) => ({ ...HEAD_RUN, fixedTests: value as FixedTestPair })),
  ];
  for (const run of runs) {
    assert.deepEqual(await failing(bound, run), ['repro: fixed-tests']);
    assert.equal(reproProofGap(recorded, rerun(run), false, { kind: 'change' }), 'fixed-tests');
  }
  assert.equal(reproProofGap(recorded, rerun(FIXED_HEAD), false, { kind: 'change' }), undefined);
});

test('lost base evidence, a missing rerun and a head-only pair fail closed', async () => {
  const lostPair: WorkItem = { ...ordinary, history: bound.history };
  const lostProof: WorkItem = { ...work(), history: bound.history };
  assert.deepEqual(await failing(lostPair, HEAD_RUN), ['repro: fixed-tests']);
  assert.deepEqual(await failing(lostProof), ['repro: fixed-tests']);
  assert.deepEqual(await failing(bound), ['repro: rerun missing', 'repro: fixed-tests']);
  assert.deepEqual(await failing(ordinary, FIXED_HEAD), ['repro: fixed-tests']);
});

test('ordinary change proofs carry no fixed test field', async () => {
  const outcome = await gate(ordinary, HEAD_RUN);
  assert.ok(outcome.passed);
  assert.equal(Object.hasOwn(outcome.proof, 'fixedTests'), false);
});

test('a policy finding offers no exception target without the registered pair', async () => {
  const check = async (): Promise<GateReport> => ({
    ...REPORT, status: 'fail', checks: [{
      tool: 'policy', mode: 'baseline-fingerprint', status: 'fail', command: 'svega TypeScript policy audit', durationMs: 1, suppressedBaselineCount: 0,
      blocking: [{
        tool: 'policy', ruleId: 'ts/no-non-null-assertion', file: 'src/a.ts', line: 3, column: 7, severity: 'error', message: 'Null.',
      }],
    }],
  });
  const matched = await gate(bound, FIXED_HEAD, { check });
  const missing = await gate(bound, HEAD_RUN, { check });
  assert.ok(!matched.passed && !missing.passed);
  assert.notEqual(matched.failure.exceptionTarget, undefined);
  assert.equal(missing.failure.exceptionTarget, undefined);
});
