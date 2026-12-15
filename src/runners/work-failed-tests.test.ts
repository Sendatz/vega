import assert from 'node:assert/strict';
import test from 'node:test';
import { createWork } from '../core/work.js';
import type { GateReport, TestRunResult } from '../types.js';
import { runWorkGate, type RunWorkGateOptions } from './work.js';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const NOW = '2026-01-01T00:00:00.000Z';
const item = createWork({
  title: 'Record failed test names', kind: 'change', ownerId: 'worker',
  binding: { ownership: 'vega', worktreeRoot: '/w', branch: 'svega/work-w1', baseRef: 'main', baseSha: BASE },
}, 'w1', NOW);
const policy = { tool: 'policy', mode: 'diff-lines', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'policy' } as const;
const report: GateReport = { stack: 'generic', worktreeRoot: '/w', baseSha: BASE, status: 'pass', totalDurationMs: 1, checks: [policy] };
const TAP_FAILED = 'TAP version 13\nnot ok 1 - adds the tax\n  ---\n  ...\nok 2 - keeps the total\nnot ok 3 - rounds the fee\n1..3\n';

type TestResult = Awaited<ReturnType<NonNullable<RunWorkGateOptions['test']>>>;

function failed(overrides: Partial<TestRunResult>): TestRunResult {
  return { tool: 'generic-test', mode: 'unit', status: 'fail', exitCode: 1, durationMs: 1, command: 'node --test', stdout: '', stderr: '', ...overrides };
}

async function failure(testResult: TestResult, checked: GateReport = report) {
  const outcome = await runWorkGate({
    item, headSha: HEAD, baseSha: BASE, policyHash: '1'.repeat(64), now: NOW, testModeName: 'unit',
    snapshot: async () => 'c'.repeat(40), check: async () => checked, test: async () => testResult,
  });
  assert.equal(outcome.passed, false);
  if (outcome.passed) throw new Error('expected a failed gate');
  return outcome;
}

test('R1 a failing TAP run records its failed test names after the failing list', async () => {
  const outcome = await failure(failed({ stdout: TAP_FAILED }));
  assert.deepEqual(outcome.failure.failedTests, ['adds the tax', 'rounds the fee']);
  assert.deepEqual(outcome.failure.failing, ['test:unit (exit 1)']);
  assert.deepEqual(Object.keys(outcome.failure), ['headSha', 'failing', 'failedTests', 'ranAt']);
  assert.equal(outcome.reason, 'test:unit (exit 1)');
});

test('R2 a failing run with empty stdout adds no failedTests key', async () => {
  const outcome = await failure(failed({}));
  assert.equal('failedTests' in outcome.failure, false);
  assert.deepEqual(Object.keys(outcome.failure), ['headSha', 'failing', 'ranAt']);
});

test('R3 a failing run whose stdout names no TAP failure adds no key', async () => {
  const outcome = await failure(failed({ stdout: '✖ adds the tax (0.7ms)\nℹ fail 1\n' }));
  assert.equal('failedTests' in outcome.failure, false);
});

test('R4 a result without a stdout field is accepted and adds no key', async () => {
  const outcome = await failure({ mode: 'unit', status: 'fail', exitCode: 1, stderr: '' });
  assert.equal('failedTests' in outcome.failure, false);
  assert.deepEqual(outcome.failure.failing, ['test:unit (exit 1)']);
});

test('R5 a passing test run adds no names even when another check fails', async () => {
  const blocked: GateReport = { ...report, status: 'fail', checks: [{ ...policy, status: 'fail', error: 'denied' }] };
  const outcome = await failure(failed({ status: 'pass', exitCode: 0, execution: { status: 'success' }, stdout: 'not ok 1 - leftover\n' }), blocked);
  assert.deepEqual(outcome.failure.failing, ['policy: denied']);
  assert.equal('failedTests' in outcome.failure, false);
});

test('R6 at most 20 names are recorded, in order', async () => {
  const stdout = Array.from({ length: 25 }, (_, index) => `not ok ${index + 1} - case ${index + 1}`).join('\n');
  const outcome = await failure(failed({ stdout }));
  assert.deepEqual(outcome.failure.failedTests, Array.from({ length: 20 }, (_, index) => `case ${index + 1}`));
});

test('R7 TAP printed on stderr is not read', async () => {
  const outcome = await failure(failed({ stderr: TAP_FAILED }));
  assert.equal('failedTests' in outcome.failure, false);
  assert.deepEqual(outcome.failure.failing, ['test:unit (TAP version 13)']);
});

test('R8 a test run that errored records the names it printed', async () => {
  const outcome = await failure(failed({ status: 'error', stdout: TAP_FAILED }));
  assert.deepEqual(outcome.failure.failedTests, ['adds the tax', 'rounds the fee']);
});

test('R9 names come after the other failing entries without changing them', async () => {
  const blocked: GateReport = { ...report, status: 'fail', checks: [{ ...policy, status: 'fail', error: 'denied' }] };
  const outcome = await failure(failed({ stdout: TAP_FAILED }), blocked);
  assert.deepEqual(outcome.failure.failing, ['policy: denied', 'test:unit (exit 1)']);
  assert.deepEqual(outcome.failure.failedTests, ['adds the tax', 'rounds the fee']);
  assert.equal(outcome.reason, 'policy: denied; test:unit (exit 1)');
});

test('R10 a TAP failure without a test number adds no key', async () => {
  const outcome = await failure(failed({ stdout: 'not ok  - no number\n' }));
  assert.equal('failedTests' in outcome.failure, false);
});

test('R11 an additional carriage return at line end adds no key', async () => {
  const outcome = await failure(failed({ stdout: 'not ok 1 - two CR\r\r\n' }));
  assert.equal('failedTests' in outcome.failure, false);
});

test('R12 a carriage return inside a name adds no key', async () => {
  const outcome = await failure(failed({ stdout: 'not ok 1 - inner\rCR\n' }));
  assert.equal('failedTests' in outcome.failure, false);
});
