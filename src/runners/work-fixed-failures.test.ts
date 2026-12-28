import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { applyRepro, createWork, type ReproRun } from '../core/work.js';
import type { FixedTestPair, FixedTestResult, GateReport, RatchetedCheckResult } from '../types.js';
import { runWorkGate, type RunWorkGateOptions } from './work.js';

const NOW = '2026-01-01T00:00:00.000Z';
const BASE = 'a'.repeat(40);
const FIXED = 'The existing test failed on the head: original. The requirement test failed on the head: addition.';

function result(role: string, source: string, failed: readonly string[]): FixedTestResult {
  return {
    path: resolve('fixed', `${role}.cjs`), sourceDigest: source.repeat(64), names: [`${role} case`], failed,
    exitCode: failed.length > 0 ? 1 : 0, stdoutDigest: 'c'.repeat(64), stderrDigest: 'd'.repeat(64),
  };
}

const pair = (failed: readonly string[]): FixedTestPair =>
  ({ existing: result('existing', 'a', []), requirement: result('requirement', 'b', failed) });
const run: ReproRun = {
  command: ['node', '--test', resolve('fixed', 'existing.cjs')], exitCode: 0, timedOut: false,
  stdoutDigest: 'c'.repeat(64), stderrDigest: 'd'.repeat(64), baseSha: BASE, isolated: true, durationMs: 1,
};
const item = applyRepro(createWork({
  title: 'Fixed', kind: 'change', ownerId: 'owner',
  binding: { ownership: 'vega', worktreeRoot: '/tmp/fixed', branch: 'fixed', baseRef: 'main', baseSha: BASE },
}, 'task-1', NOW), { ...run, fixedTests: pair(['requirement case']) }, true, NOW);
const policy: RatchetedCheckResult = {
  tool: 'policy', mode: 'baseline-fingerprint', status: 'fail', durationMs: 1, suppressedBaselineCount: 0,
  command: 'svega TypeScript policy audit',
  blocking: [{
    tool: 'policy', ruleId: 'ts/no-non-null-assertion', file: 'src/a.ts', line: 3, column: 7, severity: 'error', message: 'Null.',
  }],
};
const report: GateReport = {
  stack: 'generic', worktreeRoot: '/tmp/fixed', baseSha: BASE, status: 'fail', totalDurationMs: 1, checks: [policy],
};

function gate(overrides: Partial<RunWorkGateOptions> = {}) {
  return runWorkGate({
    item, headSha: 'b'.repeat(40), baseSha: BASE, policyHash: '1'.repeat(64), now: NOW,
    snapshot: async () => 'c'.repeat(40), check: async () => report,
    test: async () => ({ mode: 'unit', status: 'pass', exitCode: 0, stderr: '', execution: { status: 'success' } }),
    rerunRepro: async () => new Error(FIXED),
    ...overrides,
  });
}

test('a fixed test failure keeps every other cause and both snapshots', async () => {
  const calls: string[] = [];
  const outcome = await gate({
    snapshot: async () => String(calls.push('snapshot')),
    check: async () => {
      calls.push('check');
      return {
        ...report, checks: [{ ...policy, tool: 'tsc' }], models: [{
          id: 'm', origin: { source: 'repository', root: '/repo' }, policy: 'required', blocking: true, solverStatus: 'fail',
          mutantStatus: 'not-run', witnessStatus: 'not-run', driftStatus: 'current', durationMs: 1,
        }],
      };
    },
    test: async () => {
      calls.push('test');
      return { mode: 'unit', status: 'fail', exitCode: 1, stderr: 'unit broke' };
    },
    rerunRepro: async () => {
      calls.push('repro');
      return new Error(FIXED);
    },
  });
  assert.ok(!outcome.passed);
  assert.deepEqual(calls, ['snapshot', 'check', 'test', 'repro', 'snapshot']);
  assert.deepEqual(outcome.failure.failing, [
    'The worktree changed during the gate.', 'tsc: 1 blocking findings',
    'model:m: solver=fail, mutant=not-run, sync=current', 'test:unit (unit broke)', FIXED,
  ]);
  assert.equal('proof' in outcome, false);
});

test('a fixed test failure withdraws the exception target and fails alone', async () => {
  const eligible = await gate({
    rerunRepro: async () => ({
      run: { ...run, fixedTests: pair([]) }, execution: { status: 'success' }, stdoutTruncated: false, stderrTruncated: false,
    }),
  });
  const refused = await gate();
  const alone = await gate({ check: async () => ({ ...report, status: 'pass', checks: [] }) });
  assert.ok(!eligible.passed && !refused.passed && !alone.passed);
  assert.notEqual(eligible.failure.exceptionTarget, undefined);
  assert.equal(refused.failure.exceptionTarget, undefined);
  assert.deepEqual(refused.failure.failing, ['policy: 1 blocking findings', FIXED]);
  assert.deepEqual(alone.failure.failing, [FIXED]);
});

test('thrown rerun and second snapshot errors still stop the gate', async () => {
  const broken = new Error('broken');
  let snapshots = 0;
  await assert.rejects(gate({ rerunRepro: async () => { throw broken; } }), broken);
  await assert.rejects(gate({
    snapshot: async () => {
      snapshots += 1;
      if (snapshots === 2) throw broken;
      return 'c'.repeat(40);
    },
  }), broken);
});
