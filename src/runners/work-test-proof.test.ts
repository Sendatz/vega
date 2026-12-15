import assert from 'node:assert/strict';
import test from 'node:test';
import { createWork } from '../core/work.js';
import type { RatchetedCheckResult as CheckResult, GateReport, TestExecutionEvidence, TestRunResult } from '../types.js';
import { runWorkGate } from './work.js';

const BASE = 'a'.repeat(40);
const NOW = '2026-01-01T00:00:00.000Z';
const item = createWork({
  title: 'Verify a unit test result', kind: 'change', ownerId: 'worker',
  binding: { ownership: 'vega', worktreeRoot: '/w', branch: 'svega/work-w1', baseRef: 'main', baseSha: BASE },
}, 'w1', NOW);
const policy: CheckResult = { tool: 'policy', mode: 'diff-lines', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'policy' };
const tap = (status: TestExecutionEvidence['status'], counts: Partial<TestExecutionEvidence> = {}): TestExecutionEvidence =>
  ({ status, format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0, ...counts });
const SUCCESS = tap('success');

function result(overrides: Partial<TestRunResult>): TestRunResult {
  return { tool: 'node-test', mode: 'unit', status: 'pass', exitCode: 0, execution: SUCCESS, durationMs: 1, command: 'node --test', stdout: '', stderr: '', ...overrides };
}

async function failing(testResult: TestRunResult, options: { readonly testModeName?: string; readonly checks?: readonly CheckResult[] } = { testModeName: 'unit' }) {
  const report: GateReport = { stack: 'generic', worktreeRoot: '/w', baseSha: BASE, status: 'pass', totalDurationMs: 1, checks: options.checks ?? [policy] };
  const outcome = await runWorkGate({
    item, headSha: 'b'.repeat(40), baseSha: BASE, policyHash: '1'.repeat(64), now: NOW,
    snapshot: async () => 'c'.repeat(40), check: async () => report, test: async () => testResult,
    ...(options.testModeName === undefined ? {} : { testModeName: options.testModeName }),
  });
  return outcome.passed ? undefined : outcome.failure.failing;
}

test('E1 a passing assertion with success evidence passes', async () => {
  assert.equal(await failing(result({})), undefined);
});

test('E2 an empty test file (unknown) fails', async () => {
  assert.deepEqual(await failing(result({ execution: tap('unknown') })), ['test:unit (execution unknown)']);
});

test('E3 no test file (not-run, 0 tests) fails', async () => {
  assert.deepEqual(await failing(result({ execution: tap('not-run', { total: 0, passed: 0 }) })), ['test:unit (execution not-run)']);
});

test('E4 a failing assertion keeps the existing message', async () => {
  assert.deepEqual(await failing(result({ status: 'fail', exitCode: 1, execution: tap('failure', { passed: 0, failed: 1 }) })), ['test:unit (exit 1)']);
});

test('E5 missing execution evidence fails', async () => {
  const { execution, ...missing } = result({});
  assert.deepEqual(execution, SUCCESS);
  assert.deepEqual(await failing(missing), ['test:unit (execution missing)']);
});

test('E6 a result for another mode fails', async () => {
  assert.deepEqual(await failing(result({ mode: 'integration' })), ['test:unit (ran mode integration)']);
});

test('E7 status pass with a nonzero exit fails', async () => {
  assert.deepEqual(await failing(result({ exitCode: 1 })), ['test:unit (exit 1)']);
});

test('E8 an all-skipped run fails', async () => {
  assert.deepEqual(await failing(result({ execution: tap('skipped', { passed: 0, skipped: 1 }) })), ['test:unit (execution skipped)']);
});

test('E9 another passing exercising check does not rescue an unproven test', async () => {
  const custom: CheckResult = { ...policy, tool: 'custom', evidence: 'exercise', execution: 'success', command: 'example' };
  assert.deepEqual(await failing(result({ execution: tap('not-run', { total: 0, passed: 0 }) }), { testModeName: 'unit', checks: [policy, custom] }),
    ['test:unit (execution not-run)']);
});

test('E10 mode is checked before exit code and execution', async () => {
  assert.deepEqual(await failing(result({ mode: 'e2e', exitCode: 2, execution: tap('unknown') })), ['test:unit (ran mode e2e)']);
});

test('E11 exit code is checked before execution', async () => {
  assert.deepEqual(await failing(result({ exitCode: 2, execution: tap('unknown') })), ['test:unit (exit 2)']);
});

test('E12 without testModeName the mode is not compared', async () => {
  assert.equal(await failing(result({ mode: 'integration' }), {}), undefined);
});

test('E13 a non-pass status keeps the first stderr line and is reported once', async () => {
  assert.deepEqual(await failing(result({ status: 'error', exitCode: 1, stderr: 'No test command\nmore', execution: { status: 'not-run' } })),
    ['test:unit (No test command)']);
});

test('E14 mode comparison is exact', async () => {
  assert.deepEqual(await failing(result({}), { testModeName: 'Unit' }), ['test:Unit (ran mode unit)']);
});

test('E15 jest and vitest success evidence pass', async () => {
  assert.equal(await failing(result({ execution: { status: 'success', format: 'jest', total: 3, passed: 3, failed: 0, skipped: 0, cancelled: 0 } })), undefined);
  assert.equal(await failing(result({ execution: { status: 'success', format: 'vitest', total: 3, passed: 3, failed: 0, skipped: 0, cancelled: 0 } })), undefined);
});
