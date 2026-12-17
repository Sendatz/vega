import assert from 'node:assert/strict';
import test from 'node:test';
import { createWork } from '../core/work.js';
import type { GateReport, TestExecutionEvidence, TestRunResult } from '../types.js';
import { runWorkGate, type RunWorkGateOptions } from './work.js';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const NOW = '2026-01-01T00:00:00.000Z';
const item = createWork({
  title: 'Verify a unit test result', kind: 'change', ownerId: 'worker',
  binding: { ownership: 'vega', worktreeRoot: '/w', branch: 'svega/work-w1', baseRef: 'main', baseSha: BASE },
}, 'w1', NOW);
const report: GateReport = {
  stack: 'generic', worktreeRoot: '/w', baseSha: BASE, status: 'pass', totalDurationMs: 1,
  checks: [{ tool: 'policy', mode: 'diff-lines', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'policy' }],
};
const tap = (status: TestExecutionEvidence['status']): TestExecutionEvidence =>
  ({ status, format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 });

type TestResult = Awaited<ReturnType<NonNullable<RunWorkGateOptions['test']>>>;
const carried: TestResult['execution'] = { status: 'success' };

function result(overrides: Partial<TestRunResult>): TestRunResult {
  return { tool: 'node-test', mode: 'unit', status: 'pass', exitCode: 0, durationMs: 1, command: 'node --test', stdout: '', stderr: '', ...overrides };
}

function gate(testResult: TestRunResult | undefined, testModeName: string | undefined = 'unit', checked: GateReport = report) {
  return runWorkGate({
    item, headSha: HEAD, baseSha: BASE, policyHash: '1'.repeat(64), now: NOW,
    snapshot: async () => TREE, check: async () => checked,
    ...(testResult === undefined ? {} : { test: async () => testResult }),
    ...(testModeName === undefined ? {} : { testModeName }),
  });
}

test('P0 the test option type carries execution evidence', () => {
  assert.deepEqual(carried, { status: 'success' });
});

test('P1 a successful execution is recorded on the proof unchanged', async () => {
  const outcome = await gate(result({ execution: tap('success') }));
  assert.equal(outcome.passed, true);
  if (!outcome.passed) return;
  assert.deepEqual(outcome.proof.testExecution, tap('success'));
  assert.equal(outcome.proof.testMode, 'unit');
  assert.equal(outcome.proof.summary, 'policy:pass, test:unit:pass');
});

test('P2 an unknown execution fails with one message and no proof', async () => {
  const outcome = await gate(result({ execution: tap('unknown') }));
  assert.equal(outcome.passed, false);
  assert.equal('proof' in outcome, false);
  if (outcome.passed) return;
  assert.deepEqual(outcome.failure.failing, ['test:unit (execution unknown)']);
});

test('P3 a not-run execution fails with one message and no proof', async () => {
  const execution: TestExecutionEvidence = { status: 'not-run', format: 'tap', total: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0 };
  const outcome = await gate(result({ execution }));
  assert.equal(outcome.passed, false);
  assert.equal('proof' in outcome, false);
  if (outcome.passed) return;
  assert.deepEqual(outcome.failure.failing, ['test:unit (execution not-run)']);
});

test('P4 a result without execution fails with one message and no proof', async () => {
  const outcome = await gate(result({}));
  assert.equal(outcome.passed, false);
  assert.equal('proof' in outcome, false);
  if (outcome.passed) return;
  assert.deepEqual(outcome.failure.failing, ['test:unit (execution missing)']);
});

test('P5 successful evidence without counts is not padded or defaulted', async () => {
  const outcome = await gate(result({ execution: { status: 'success' } }));
  assert.equal(outcome.passed, true);
  if (!outcome.passed) return;
  assert.deepEqual(outcome.proof.testExecution, { status: 'success' });
});

test('P5 unknown evidence without counts is rejected', async () => {
  const outcome = await gate(result({ execution: { status: 'unknown' } }));
  assert.equal(outcome.passed, false);
  assert.equal('proof' in outcome, false);
  if (outcome.passed) return;
  assert.deepEqual(outcome.failure.failing, ['test:unit (execution unknown)']);
});

test('P6 a failing test still fails with the same message and no proof', async () => {
  const outcome = await gate(result({ status: 'fail', exitCode: 1, execution: { ...tap('failure'), passed: 0, failed: 1 } }));
  assert.equal(outcome.passed, false);
  if (outcome.passed) return;
  assert.deepEqual(outcome.failure.failing, ['test:unit (exit 1)']);
});

test('P7 without a test option the proof has neither testMode nor testExecution', async () => {
  const tsc = { tool: 'tsc', mode: 'diff-files', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'tsc' } as const;
  const staticOnly = await gate(undefined, undefined, { ...report, checks: [...report.checks, tsc] });
  assert.equal(staticOnly.passed, false);
  assert.equal('proof' in staticOnly, false);

  const nodeTest = { tool: 'node-test', mode: 'diff-files', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'node --test', execution: 'success' } as const;
  const outcome = await gate(undefined, undefined, { ...report, checks: [...report.checks, tsc, nodeTest] });
  assert.equal(outcome.passed, true);
  if (!outcome.passed) return;
  assert.equal('testMode' in outcome.proof, false);
  assert.equal('testExecution' in outcome.proof, false);
});

test('P8 matching mode records proof fields and excludes other result fields', async () => {
  const outcome = await gate(result({ execution: tap('success'), mode: 'unit' }));
  assert.equal(outcome.passed, true);
  if (!outcome.passed) return;
  assert.equal(outcome.proof.testMode, 'unit');
  assert.deepEqual(Object.keys(outcome.proof).filter((key) => key.startsWith('test')), ['testMode', 'testExecution']);
});

test('P8 mismatched mode is rejected before proof fields are copied', async () => {
  const outcome = await gate(result({ execution: tap('success'), mode: 'integration' }));
  assert.equal(outcome.passed, false);
  assert.equal('proof' in outcome, false);
  if (outcome.passed) return;
  assert.deepEqual(outcome.failure.failing, ['test:unit (ran mode integration)']);
});

test('P9 the evidence keeps the key order the runner gave', async () => {
  const execution: TestExecutionEvidence = { cancelled: 0, skipped: 0, failed: 0, passed: 1, total: 1, format: 'tap', status: 'success' };
  const outcome = await gate(result({ execution }));
  assert.equal(outcome.passed, true);
  if (!outcome.passed) return;
  assert.deepEqual(Object.keys(outcome.proof.testExecution ?? {}), ['cancelled', 'skipped', 'failed', 'passed', 'total', 'format', 'status']);
  assert.equal(JSON.stringify(outcome.proof.testExecution), JSON.stringify(execution));
});
