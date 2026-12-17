import assert from 'node:assert/strict';
import test from 'node:test';
import type { ReproRerun } from '../core/repro-proof.js';
import { applyGate, applyRepro, createWork, type ReproRun } from '../core/work.js';
import type { ExceptionTarget, GateFinding, GateReport, RatchetedCheckResult, TestRunResult, WorkItem } from '../types.js';
import { runWorkGate, type RunWorkGateOptions } from './work.js';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const OTHER = 'd'.repeat(40);
const POLICY_HASH = 'e'.repeat(64);
const NOW = '2026-01-01T00:00:00.000Z';

function work(id: string): WorkItem {
  return createWork({
    title: 'Add flag', kind: 'change', ownerId: 'ana',
    binding: { ownership: 'vega', worktreeRoot: '/repo', branch: 'topic', baseRef: 'main', baseSha: BASE },
  }, id, NOW);
}

const finding: GateFinding = {
  tool: 'policy', ruleId: 'ts/no-non-null-assertion', file: 'src/a dir ü/index.ts',
  line: 3, column: 7, severity: 'error', message: 'Check for null.',
};
const policy: RatchetedCheckResult = {
  tool: 'policy', mode: 'baseline-fingerprint', status: 'fail', command: 'svega TypeScript policy audit',
  durationMs: 1, blocking: [finding], suppressedBaselineCount: 0,
};
const tsc: RatchetedCheckResult = {
  tool: 'tsc', mode: 'baseline-fingerprint', status: 'pass', command: 'tsc --noEmit',
  durationMs: 1, blocking: [], suppressedBaselineCount: 0,
};
const nodeTest: RatchetedCheckResult = { ...tsc, tool: 'node-test', command: 'node --test', execution: 'success' };
const pattern: RatchetedCheckResult = { ...tsc, tool: 'pattern', command: 'pattern' };
const report: GateReport = {
  stack: 'node-ts', worktreeRoot: '/repo', baseSha: BASE, status: 'fail', checks: [tsc, nodeTest, policy], totalDurationMs: 2,
};
const testRun: TestRunResult = {
  tool: 'node-test', mode: 'unit', status: 'pass', exitCode: 0, durationMs: 1, command: 'node --test',
  stdout: '', stderr: '', execution: { status: 'success' },
};
const repro: ReproRun = {
  command: ['node', 'repro.js'], exitCode: 0, timedOut: false, stdoutDigest: '1'.repeat(64),
  stderrDigest: '2'.repeat(64), baseSha: BASE, isolated: true, durationMs: 1,
};
const target: ExceptionTarget = {
  taskId: 'task-1', ownerId: 'ana', baseSha: BASE, headSha: HEAD, treeSha: TREE, policyHash: POLICY_HASH,
  ruleId: 'ts/no-non-null-assertion', file: finding.file, line: 3, column: 7,
};
const POLICY_REASON = 'policy: 1 blocking findings';

function options(overrides: Partial<RunWorkGateOptions> = {}): RunWorkGateOptions {
  return {
    item: work('task-1'), headSha: HEAD, baseSha: BASE, policyHash: POLICY_HASH, now: NOW,
    snapshot: async () => TREE, check: async () => report, ...overrides,
  };
}

const checked = (change: Partial<GateReport>): Partial<RunWorkGateOptions> => ({ check: async () => ({ ...report, ...change }) });
const withPolicy = (change: Partial<RatchetedCheckResult>, others: readonly RatchetedCheckResult[] = [tsc, nodeTest]) =>
  checked({ checks: [...others, { ...policy, ...change }] });
const tested = (change: Partial<TestRunResult>): Partial<RunWorkGateOptions> => ({ test: async () => ({ ...testRun, ...change }) });
const rerun = (change: Partial<ReproRun>): ReproRerun => ({
  run: { ...repro, ...change }, execution: { status: 'success' }, stdoutTruncated: false, stderrTruncated: false,
});
const reproduced = (change: Partial<ReproRun>): Partial<RunWorkGateOptions> =>
  ({ item: applyRepro(work('task-1'), repro, true, NOW), rerunRepro: async () => rerun(change) });

async function failureOf(overrides: Partial<RunWorkGateOptions>) {
  const outcome = await runWorkGate(options(overrides));
  assert.equal(outcome.passed, false);
  if (outcome.passed) throw new Error('unreachable');
  assert.equal('proof' in outcome, false);
  return outcome;
}

test('a sole eligible policy finding still fails and carries its exception target', async () => {
  assert.deepEqual(await failureOf({}), {
    passed: false,
    failure: { headSha: HEAD, failing: [POLICY_REASON], exceptionTarget: target, ranAt: NOW },
    reason: POLICY_REASON,
  });
});

test('passing test, reproduction and pattern evidence keep the target', async () => {
  const policyOnly = checked({ checks: [policy] });
  const cases: readonly Partial<RunWorkGateOptions>[] = [
    { ...tested({}), testModeName: 'unit', ...reproduced({}) },
    { ...policyOnly, ...tested({}) },
    { ...policyOnly, ...reproduced({}) },
    { ...checked({ checks: [pattern, policy] }), ...tested({}) },
    checked({ checks: [pattern, nodeTest, policy] }),
  ];
  for (const overrides of cases) {
    assert.deepEqual((await failureOf(overrides)).failure.exceptionTarget, target);
  }
});

test('evidence that exercises nothing never offers an exception target', async () => {
  const rawPatternFlag = { hasNonSkipPatternCheck: true };
  const policyOnly = checked({ checks: [policy] });
  const { execution: _execution, ...unverified } = nodeTest;
  const cases: Readonly<Record<string, Partial<RunWorkGateOptions>>> = {
    'raw pattern flag alone': { ...policyOnly, ...rawPatternFlag },
    'pattern report alone': checked({ checks: [pattern, policy] }),
    'tsc alone': checked({ checks: [tsc, policy] }),
    'skipped node test': checked({ checks: [{ ...nodeTest, status: 'skip', execution: 'not-run' }, policy] }),
    'unverified node test': checked({ checks: [unverified, policy] }),
    'failed node test execution': checked({ checks: [{ ...nodeTest, execution: 'failure' }, policy] }),
  };
  for (const [name, overrides] of Object.entries(cases)) {
    assert.deepEqual(await failureOf(overrides), {
      passed: false,
      failure: { headSha: HEAD, failing: [POLICY_REASON], ranAt: NOW },
      reason: POLICY_REASON,
    }, name);
  }
});

test('the stored failure keeps the target', async () => {
  const item: WorkItem = { ...work('task-1'), kind: 'change', stage: 'in-progress' };
  const outcome = await runWorkGate(options({ item }));
  const next = applyGate(item, outcome, NOW);
  assert.equal(next.stage, 'in-progress');
  if (next.stage !== 'in-progress') return;
  assert.deepEqual(next.lastGate?.exceptionTarget, target);
});

test('no other failure gains an exception target', async () => {
  let snapshots = 0;
  const suppression: RatchetedCheckResult = { ...tsc, tool: 'suppression', command: 'suppression' };
  const failedTsc: RatchetedCheckResult = { ...tsc, status: 'fail', blocking: [{ ...finding, tool: 'tsc' }] };
  const blockingModel: NonNullable<GateReport['models']>[number] = {
    id: 'm', origin: { source: 'repository', root: '/repo' }, policy: 'required', blocking: true, solverStatus: 'fail',
    mutantStatus: 'not-run', witnessStatus: 'not-run', driftStatus: 'current', durationMs: 1,
  };
  const cases: Readonly<Record<string, Partial<RunWorkGateOptions>>> = {
    'snapshot drift': { snapshot: async () => (snapshots++ === 0 ? OTHER : TREE) },
    'second tool fails': withPolicy({}, [failedTsc]),
    'other tool alone': checked({ checks: [failedTsc] }),
    'custom check alone': checked({ checks: [tsc, nodeTest, { ...policy, tool: 'custom', customCheckId: 'c1' }] }),
    'custom policy': withPolicy({ customCheckId: 'c1' }),
    'policy disabled': withPolicy({ status: 'skip', blocking: [], skip: { kind: 'disabled', reason: 'off' } }),
    'strict mode': withPolicy({ mode: 'diff-lines' }),
    'policy error': withPolicy({ status: 'error', error: 'crashed' }),
    'two findings': withPolicy({ blocking: [finding, { ...finding, line: 4 }] }),
    'other rule': withPolicy({ blocking: [{ ...finding, ruleId: 'ts/no-explicit-any' }] }),
    'skipped-only': withPolicy({}, [{ ...tsc, status: 'skip' }]),
    'static audits only': withPolicy({}, [suppression]),
    'bad repro exit': reproduced({ exitCode: 1 }),
    'repro timeout': reproduced({ timedOut: true }),
    'repro signal': reproduced({ signal: 'SIGKILL' }),
    'failed test': tested({ status: 'fail', exitCode: 1 }),
    'wrong test mode': { ...tested({ mode: 'integration' }), testModeName: 'unit' },
    'test exit': tested({ exitCode: 1 }),
    'test not run': tested({ execution: { status: 'not-run' } }),
    'test without execution': { test: async () => ({ mode: 'unit', status: 'pass', exitCode: 0, stderr: '' }) },
    'blocking model': checked({ models: [blockingModel] }),
    'gate base differs from task base': { baseSha: OTHER, ...checked({ baseSha: OTHER }) },
    'report base differs': checked({ baseSha: OTHER }),
    'legacy task id': { item: work('w1') },
  };
  for (const [name, overrides] of Object.entries(cases)) {
    snapshots = 0;
    const { failure } = await failureOf(overrides);
    assert.equal('exceptionTarget' in failure, false, name);
    assert.equal(failure.failing.includes('Nothing exercised this change. Run svega pack generate.'), false, name);
  }
});
