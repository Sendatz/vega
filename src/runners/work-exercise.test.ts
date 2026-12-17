import assert from 'node:assert/strict';
import test from 'node:test';
import { applyRepro, createWork } from '../core/work.js';
import type { GateReport } from '../types.js';
import { runWorkGate } from './work.js';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const TREE_SHA = 'c'.repeat(40);
const POLICY_HASH = 'd'.repeat(64);
const T0 = '2026-01-01T00:00:00.000Z';

function report(
  checks: GateReport['checks'],
  changedFiles: readonly string[] | undefined = ['src/sample.ts'],
): GateReport & { readonly changedFiles?: readonly string[] } {
  return {
    stack: 'node-ts',
    worktreeRoot: '/tmp/wt',
    baseSha: BASE_SHA,
    status: 'pass',
    checks,
    totalDurationMs: 1,
    ...(changedFiles === undefined ? {} : { changedFiles }),
  };
}

async function gate(
  value: GateReport & { readonly changedFiles?: readonly string[] },
  testResult?: {
    readonly mode: string;
    readonly status: 'pass' | 'fail';
    readonly exitCode: number;
    readonly stderr: string;
    readonly execution: { readonly status: 'success' | 'failure' | 'not-run'; readonly format: 'tap'; readonly total: number; readonly passed: number; readonly failed: number; readonly skipped: number; readonly cancelled: number };
  },
) {
  const item = createWork({
    title: 'Exercise evidence',
    kind: 'change',
    ownerId: 'ana',
    binding: { ownership: 'vega', worktreeRoot: '/tmp/wt', branch: 'svega/work-w1', baseRef: 'main', baseSha: BASE_SHA },
  }, 'w1', T0);
  return runWorkGate({
    item,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash: POLICY_HASH,
    snapshot: async () => TREE_SHA,
    check: async () => value,
    ...(testResult === undefined ? {} : { test: async () => testResult }),
  });
}

async function gateWithRepro(
  value: GateReport & { readonly changedFiles?: readonly string[] },
  kind: 'bug' | 'change',
  execution: { readonly status: 'unknown' | 'success' | 'skipped' },
  options: { readonly explicitTest?: boolean; readonly timeout?: boolean; readonly signal?: string; readonly syntax?: boolean } = {},
) {
  const item = createWork({
    title: 'Exercise evidence',
    kind,
    ownerId: 'ana',
    binding: { ownership: 'vega', worktreeRoot: '/tmp/wt', branch: 'svega/work-w1', baseRef: 'main', baseSha: BASE_SHA },
  }, 'w1', T0);
  const command = options.syntax ? ['node', '--check', 'sample.js'] : ['node', 'sample.js'];
  const baseRun = {
    command,
    exitCode: kind === 'bug' ? 1 : 0,
    stdoutDigest: 'e'.repeat(64),
    stderrDigest: 'f'.repeat(64),
    baseSha: BASE_SHA,
    isolated: true,
    durationMs: 1,
    timedOut: false,
  } as const;
  const recorded = applyRepro(item, baseRun, kind === 'change', T0);
  const result = await runWorkGate({
    item: recorded,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    policyHash: POLICY_HASH,
    snapshot: async () => TREE_SHA,
    check: async () => value,
    rerunRepro: async () => ({
      run: {
        ...baseRun,
        exitCode: 0,
        ...(options.timeout ? { timedOut: true } : {}),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
      execution,
      stdoutTruncated: false,
      stderrTruncated: false,
    }),
    ...(options.explicitTest === true ? {
      test: async () => ({ mode: 'unit', status: 'pass' as const, exitCode: 0, stderr: '', execution: successfulTap }),
    } : {}),
  });
  return result;
}

const passed = {
  mode: 'diff-lines',
  status: 'pass',
  durationMs: 1,
  blocking: [],
  suppressedBaselineCount: 0,
  command: 'check',
} as const;

const successfulTap = {
  status: 'success',
  format: 'tap',
  total: 1,
  passed: 1,
  failed: 0,
  skipped: 0,
  cancelled: 0,
} as const;

test('only successful exercising checks or validated explicit test/repro evidence satisfy work gate', async () => {
  const rows = [
    { name: 'js syntax', check: { ...passed, tool: 'js-syntax' as const }, changedFiles: ['src/sample.ts'], expected: false },
    { name: 'tsc', check: { ...passed, tool: 'tsc' as const }, changedFiles: ['src/sample.ts'], expected: false },
    { name: 'pattern', check: { ...passed, tool: 'pattern' as const }, changedFiles: ['src/sample.ts'], expected: false },
    { name: 'static custom', check: { ...passed, tool: 'custom' as const, evidence: 'static' as const, execution: 'success' as const }, changedFiles: ['src/sample.ts'], expected: false },
    { name: 'exercise custom', check: { ...passed, tool: 'custom' as const, evidence: 'exercise' as const, execution: 'success' as const }, changedFiles: ['src/sample.ts'], expected: true },
    { name: 'unclassified custom', check: { ...passed, tool: 'custom' as const, execution: 'success' as const }, changedFiles: ['src/sample.ts'], expected: false },
    { name: 'failed custom exercise', check: { ...passed, tool: 'custom' as const, evidence: 'exercise' as const, execution: 'failure' as const }, changedFiles: ['src/sample.ts'], expected: false },
    { name: 'not run custom exercise', check: { ...passed, tool: 'custom' as const, evidence: 'exercise' as const, execution: 'not-run' as const }, changedFiles: ['src/sample.ts'], expected: false },
    { name: 'missing execution custom exercise', check: { ...passed, tool: 'custom' as const, evidence: 'exercise' as const }, changedFiles: ['src/sample.ts'], expected: false },
    { name: 'static custom docs only', check: { ...passed, tool: 'custom' as const, evidence: 'static' as const, execution: 'success' as const }, changedFiles: ['README.md'], expected: true },
    { name: 'static custom empty paths', check: { ...passed, tool: 'custom' as const, evidence: 'static' as const, execution: 'success' as const }, changedFiles: [], expected: false },
    { name: 'static custom missing paths', check: { ...passed, tool: 'custom' as const, evidence: 'static' as const, execution: 'success' as const }, changedFiles: undefined, expected: false },
    { name: 'static custom mixed paths', check: { ...passed, tool: 'custom' as const, evidence: 'static' as const, execution: 'success' as const }, changedFiles: ['README.md', 'src/sample.ts'], expected: false },
    { name: 'node test', check: { ...passed, tool: 'node-test' as const, execution: 'success' as const }, changedFiles: ['src/sample.ts'], expected: true },
  ] as const;

  for (const row of rows) {
    const value = report([row.check], row.changedFiles);
    const outcome = await gate(value);
    assert.equal(outcome.passed, row.expected, row.name);
  }

  const withTest = await gate(report([{ ...passed, tool: 'tsc' }]), {
    mode: 'unit', status: 'pass', exitCode: 0, stderr: '', execution: successfulTap,
  });
  assert.equal(withTest.passed, true, 'validated explicit test counts');

  const badTest = await gate(report([{ ...passed, tool: 'tsc' }]), {
    mode: 'unit', status: 'fail', exitCode: 1, stderr: 'failed', execution: { ...successfulTap, status: 'failure' },
  });
  assert.equal(badTest.passed, false, 'failed explicit test remains blocking');
});

test('proof retains exact custom check metadata without changing source checks', async () => {
  const custom = {
    ...passed,
    tool: 'custom' as const,
    customCheckId: 'api-contract',
    evidence: 'exercise' as const,
    execution: 'success' as const,
  };
  const sourceChecks = [custom];
  const outcome = await gate(report(sourceChecks));
  assert.equal(outcome.passed, true);
  if (!outcome.passed) return;
  assert.deepEqual(outcome.proof.checks, [{
    tool: 'custom',
    status: 'pass',
    customCheckId: 'api-contract',
    evidence: 'exercise',
    execution: 'success',
  }]);
  assert.deepEqual(sourceChecks, [custom]);
  const proofCheck = outcome.proof.checks[0];
  assert.ok(proofCheck);
  assert.equal(Object.hasOwn(proofCheck, 'customCheckId'), true);
});

test('silent repro runs do not count as exercised code changes', async () => {
  const silent = await gateWithRepro(report([{ ...passed, tool: 'tsc' }]), 'change', { status: 'unknown' });
  assert.equal(silent.passed, false);
  if (silent.passed) return;
  assert.ok(silent.failure.failing.includes('Nothing exercised this change. Run svega pack generate.'));

  const docsOnly = await gateWithRepro(report([{ ...passed, tool: 'tsc' }], ['docs/guide.md']), 'change', { status: 'unknown' });
  assert.equal(docsOnly.passed, true);
  if (!docsOnly.passed) return;
  assert.deepEqual(docsOnly.proof.reproRerun, {
    exitCode: 0,
    stdoutDigest: 'e'.repeat(64),
    stderrDigest: 'f'.repeat(64),
  });
});

test('a silent success after a recorded bug failure remains valid repro evidence', async () => {
  const outcome = await gateWithRepro(report([{ ...passed, tool: 'tsc' }]), 'bug', { status: 'unknown' });
  assert.equal(outcome.passed, true);
  if (!outcome.passed) return;
  assert.deepEqual(outcome.proof.reproRerun, {
    exitCode: 0,
    stdoutDigest: 'e'.repeat(64),
    stderrDigest: 'f'.repeat(64),
  });
});

test('invalid repro evidence remains blocking when an explicit test succeeds', async () => {
  const rows = [
    { name: 'skipped', execution: { status: 'skipped' as const } },
    { name: 'not executed test', execution: { status: 'unknown' as const }, syntax: true },
    { name: 'timeout', execution: { status: 'success' as const }, timeout: true },
    { name: 'signal', execution: { status: 'success' as const }, signal: 'SIGTERM' },
  ];
  for (const row of rows) {
    const outcome = await gateWithRepro(report([{ ...passed, tool: 'node-test' }]), 'change', row.execution, {
      explicitTest: true,
      ...('timeout' in row ? { timeout: row.timeout } : {}),
      ...('signal' in row ? { signal: row.signal } : {}),
      ...('syntax' in row ? { syntax: row.syntax } : {}),
    });
    assert.equal(outcome.passed, false, row.name);
    if (outcome.passed) continue;
    assert.ok(outcome.failure.failing.some((failure) => failure.startsWith('repro:')), row.name);
  }
});
