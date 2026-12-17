import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ReproRerun } from '../core/repro-proof.js';
import { exceptionTargetId } from '../core/task-exception-target.js';
import { exceptionSummary } from '../core/task-exception-text.js';
import { appendTaskException } from '../core/work-exception.js';
import {
  applyGate, applyRepro, defaultWorkStorePath, loadWorkStore, updateWorkStore, type ReproRun,
} from '../core/work.js';
import type {
  ExceptionReceipt, ExceptionTarget, GateFinding, GateReport, RatchetedCheckResult, TestRunResult, VerdictAuthPolicy, WorkItem,
} from '../types.js';
import { runWorkGate, type RunWorkGateOptions } from './work.js';

const CREATED = '2030-01-01T00:00:00.000Z';
const RAN = '2030-01-01T01:00:00.000Z';
const SIGNED = '2030-01-01T02:00:00.000Z';
const LATER = '2030-01-01T03:00:00.000Z';
const LAST = '2030-01-01T23:59:59.999Z';
const EXPIRES = '2030-01-02T00:00:00.000Z';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const OTHER = 'd'.repeat(40);
const POLICY_HASH = 'e'.repeat(64);
const POLICY_REASON = 'policy: 1 blocking findings';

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
const lint: RatchetedCheckResult = { ...tsc, tool: 'eslint', status: 'skip', command: 'eslint' };
const model: NonNullable<GateReport['models']>[number] = {
  id: 'm', origin: { source: 'repository', root: '/repo' }, policy: 'required', blocking: false, solverStatus: 'pass',
  mutantStatus: 'not-run', witnessStatus: 'not-run', driftStatus: 'current', durationMs: 1,
};
const report: GateReport = {
  stack: 'node-ts', worktreeRoot: '/repo', baseSha: BASE, status: 'fail', checks: [tsc, lint, policy],
  models: [model], modelWarnings: ['synthetic warning'], totalDurationMs: 2,
};
const testRun: TestRunResult = {
  tool: 'node-test', mode: 'unit', status: 'pass', exitCode: 0, durationMs: 1, command: 'node --test',
  stdout: '', stderr: '', execution: { status: 'success' },
};
const repro: ReproRun = {
  command: ['node', 'repro.js'], exitCode: 0, timedOut: false, stdoutDigest: '1'.repeat(64),
  stderrDigest: '2'.repeat(64), baseSha: BASE, isolated: true, durationMs: 1,
};
const rerun = (change: Partial<ReproRun> = {}): ReproRerun => ({
  run: { ...repro, ...change }, execution: { status: 'success' }, stdoutTruncated: false, stderrTruncated: false,
});
const target: ExceptionTarget = {
  taskId: 'task-1', ownerId: 'ana', baseSha: BASE, headSha: HEAD, treeSha: TREE, policyHash: POLICY_HASH,
  ruleId: 'ts/no-non-null-assertion', file: finding.file, line: 3, column: 7,
};
const auth: VerdictAuthPolicy = { rootSigningKey: 'synthetic-root-key', authorizedRoots: ['root-r'] };
const approval = { signedBy: 'root-r', reason: 'Narrowed, upstream.', proof: 'synthetic proof', expiresAt: EXPIRES };

const unrecorded = {
  id: 'task-1', title: 'Add flag', ownerId: 'ana', kind: 'change', stage: 'in-progress',
  binding: { ownership: 'vega', worktreeRoot: '/repo', branch: 'topic', baseRef: 'main', baseSha: BASE },
  rebases: 0, failedVerdicts: 0, reproAttempts: 0, createdAt: CREATED, updatedAt: CREATED,
  history: [{ at: CREATED, from: 'none', to: 'created', cause: 'add' }],
} satisfies WorkItem;
const recorded = applyRepro({ ...unrecorded, stage: 'created' }, repro, true, CREATED);
assert.ok(recorded.stage === 'created' && 'repro' in recorded && recorded.repro);
const start: WorkItem = { ...unrecorded, reproAttempts: recorded.reproAttempts, repro: recorded.repro };

function options(item: WorkItem, overrides: Partial<RunWorkGateOptions> = {}): RunWorkGateOptions {
  return {
    item, headSha: HEAD, baseSha: BASE, policyHash: POLICY_HASH, now: LATER, authPolicy: auth,
    snapshot: async () => TREE, check: async () => report,
    test: async () => testRun, testModeName: 'unit', rerunRepro: async () => rerun(),
    ...overrides,
  };
}

async function scenario() {
  const failed = applyGate(start, await runWorkGate(options(start, { now: RAN })), RAN);
  const approved = appendTaskException(failed, exceptionTargetId(target), approval, auth, SIGNED);
  const receipt = approved.history.at(-1)?.exception;
  assert.ok(receipt);
  return { failed, approved, receipt };
}

async function storeAt(t: TestContext): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'svega-exception-recheck-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = defaultWorkStorePath(dir);
  writeFileSync(path, JSON.stringify({ version: 1, updatedAt: CREATED, nextSeq: 2, items: [start] }));
  return path;
}

async function reload(path: string, item: WorkItem): Promise<WorkItem> {
  await updateWorkStore(path, (store) => ({ store: { ...store, items: [item] }, result: undefined }));
  const [loaded] = (await loadWorkStore(path)).items;
  assert.ok(loaded);
  return loaded;
}

async function passed(item: WorkItem, overrides: Partial<RunWorkGateOptions> = {}) {
  const outcome = await runWorkGate(options(item, overrides));
  if (!outcome.passed) assert.fail(outcome.reason);
  return outcome;
}

async function refused(item: WorkItem, label: string, overrides: Partial<RunWorkGateOptions> = {}) {
  const outcome = await runWorkGate(options(item, overrides));
  if (outcome.passed) assert.fail(`${label} passed`);
  assert.equal('proof' in outcome, false, label);
  return outcome;
}

const exceptionProof = (receipt: ExceptionReceipt, ranAt: string) => ({
  headSha: HEAD,
  treeSha: TREE,
  baseSha: BASE,
  policyHash: POLICY_HASH,
  summary: `tsc:pass, ${exceptionSummary(receipt)}, model:m:pass, test:unit:pass, repro:pass`,
  checks: [{ tool: 'tsc', status: 'pass' }, { tool: 'eslint', status: 'skip' }, { tool: 'policy', status: 'exception' }],
  models: [model],
  modelWarnings: ['synthetic warning'],
  testMode: 'unit',
  testExecution: { status: 'success' },
  reproRerun: { exitCode: 0, stdoutDigest: repro.stdoutDigest, stderrDigest: repro.stderrDigest },
  exception: receipt,
  ranAt,
});

test('a stored approval passes the matching fresh recheck and survives the store', async (t) => {
  const { approved, receipt } = await scenario();
  const path = await storeAt(t);
  const loaded = await reload(path, approved);
  const raw = structuredClone(report);
  const ran: string[] = [];
  const outcome = await passed(loaded, {
    check: async () => { ran.push('check'); return report; },
    test: async () => { ran.push('test'); return testRun; },
    rerunRepro: async () => { ran.push('repro'); return rerun(); },
    snapshot: async () => { ran.push('snapshot'); return TREE; },
  });
  assert.deepEqual(ran, ['snapshot', 'check', 'test', 'repro', 'snapshot']);
  assert.deepEqual(report, raw);
  assert.deepEqual(outcome.proof, exceptionProof(receipt, LATER));
  assert.equal(outcome.proof.summary.includes('policy:pass'), false);
  assert.equal(outcome.proof.summary.split(', ').filter((entry) => entry === exceptionSummary(receipt)).length, 1);
  const next = applyGate(loaded, outcome, LATER);
  const stored = await reload(path, next);
  assert.deepEqual(stored, next);
  assert.equal(stored.stage, 'checks-passed');
  assert.deepEqual(stored.history.map((event) => event.cause), ['add', 'gate', 'exception', 'gate']);
});

test('the approval applies while its own recheck holds the run, until the last millisecond', async () => {
  const { approved, receipt } = await scenario();
  const activeRun = { kind: 'gate', pid: 1, token: 'run', startedAt: LATER } as const;
  const outcome = await passed({ ...approved, activeRun }, { now: LAST });
  assert.deepEqual(outcome.proof, exceptionProof(receipt, LAST));
});

test('expiry is judged by the clock after every step has finished', async (t) => {
  const { approved, receipt } = await scenario();
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(LATER) });
  const { now: _now, ...live } = options(approved);
  const finishingAt = (time: string): RunWorkGateOptions => {
    let snapshots = 0;
    return {
      ...live,
      snapshot: async () => {
        snapshots += 1;
        if (snapshots === 2) t.mock.timers.setTime(Date.parse(time));
        return TREE;
      },
    };
  };
  const inTime = await runWorkGate(finishingAt(LAST));
  assert.ok(inTime.passed);
  assert.deepEqual(inTime.proof, exceptionProof(receipt, LATER));
  t.mock.timers.setTime(Date.parse(LATER));
  const late = await runWorkGate(finishingAt(EXPIRES));
  assert.equal(late.passed, false);
});

test('without a valid matching approval the full failure and its target remain', async () => {
  const { failed, approved, receipt } = await scenario();
  const full = (ranAt: string, changed: ExceptionTarget = target) => ({
    passed: false,
    failure: { headSha: changed.headSha, failing: [POLICY_REASON], models: [model], exceptionTarget: changed, ranAt },
    reason: POLICY_REASON,
  });
  const tampered: WorkItem = {
    ...approved,
    history: [...failed.history, {
      at: SIGNED, from: 'in-progress', to: 'in-progress', cause: 'exception', exception: { ...receipt, reason: 'Edited.' },
    }],
  };
  const stale: WorkItem = {
    ...approved,
    history: [...approved.history, { at: SIGNED, from: 'in-progress', to: 'in-progress', cause: 'gate' }],
  };
  const { authPolicy: _auth, ...unsigned } = options(approved);
  assert.deepEqual(await runWorkGate(unsigned), full(LATER), 'no auth policy');
  assert.deepEqual(await refused(failed, 'missing'), full(LATER));
  assert.deepEqual(await refused(stale, 'stale'), full(LATER));
  assert.deepEqual(await refused(tampered, 'tampered'), full(LATER));
  assert.deepEqual(await refused(approved, 'expired', { now: EXPIRES }), full(EXPIRES));
  assert.deepEqual(await refused(approved, 'revoked', { authPolicy: { ...auth, authorizedRoots: [] } }), full(LATER));
  assert.deepEqual(await refused(approved, 'rotated', { authPolicy: { ...auth, rootSigningKey: 'rotated' } }), full(LATER));
  assert.deepEqual(
    await refused(approved, 'head', { headSha: OTHER }),
    full(LATER, { ...target, headSha: OTHER }),
  );
  assert.deepEqual(
    await refused(approved, 'tree', { snapshot: async () => OTHER }),
    full(LATER, { ...target, treeSha: OTHER }),
  );
  assert.deepEqual(
    await refused(approved, 'policy', { policyHash: 'f'.repeat(64) }),
    full(LATER, { ...target, policyHash: 'f'.repeat(64) }),
  );
});

test('a valid approval excuses no second or different failure', async () => {
  const { approved } = await scenario();
  let snapshots = 0;
  const checked = (change: Partial<GateReport>): Partial<RunWorkGateOptions> =>
    ({ check: async () => ({ ...report, ...change }) });
  const withPolicy = (change: Partial<RatchetedCheckResult>) => checked({ checks: [tsc, lint, { ...policy, ...change }] });
  const tested = (change: Partial<TestRunResult>): Partial<RunWorkGateOptions> =>
    ({ test: async () => ({ ...testRun, ...change }) });
  const cases: Readonly<Record<string, Partial<RunWorkGateOptions>>> = {
    'mixed tools': checked({ checks: [{ ...tsc, status: 'fail', blocking: [{ ...finding, tool: 'tsc' }] }, policy] }),
    'two findings': withPolicy({ blocking: [finding, { ...finding, line: 4 }] }),
    'sibling file': withPolicy({ blocking: [{ ...finding, file: 'other/a dir ü/index.ts' }] }),
    'other rule': withPolicy({ blocking: [{ ...finding, ruleId: 'ts/no-explicit-any' }] }),
    'strict mode': withPolicy({ mode: 'diff-lines' }),
    'blocking model': checked({ models: [{ ...model, blocking: true }] }),
    'failed test': tested({ status: 'fail', exitCode: 1 }),
    'test not run': tested({ execution: { status: 'not-run' } }),
    'wrong test mode': tested({ mode: 'integration' }),
    'repro failure': { rerunRepro: async () => rerun({ exitCode: 1 }) },
    'repro timeout': { rerunRepro: async () => rerun({ timedOut: true }) },
    'tree drift during run': { snapshot: async () => (snapshots++ === 0 ? OTHER : TREE) },
    'task base': {
      baseSha: OTHER, recordedBaseIsAncestor: true, rerunRepro: async () => rerun({ baseSha: OTHER }),
      ...checked({ baseSha: OTHER }),
    },
  };
  for (const [label, overrides] of Object.entries(cases)) {
    await refused(approved, label, overrides);
  }
  const neverRecorded: WorkItem = { ...unrecorded, history: approved.history };
  const { test: _test, rerunRepro: _repro, testModeName: _mode, ...bare } = options(neverRecorded);
  const nothing = await runWorkGate({ ...bare, check: async () => ({ ...report, checks: [policy], models: [] }) });
  assert.equal(nothing.passed, false, 'non-exercising');
});

test('a corrected finding passes regularly and records no exception', async () => {
  const { approved } = await scenario();
  const corrected: GateReport = {
    ...report, status: 'pass', checks: [tsc, lint, { ...policy, status: 'pass', blocking: [] }],
  };
  const { proof } = await passed(approved, { check: async () => corrected });
  assert.equal('exception' in proof, false);
  assert.equal(proof.summary, 'tsc:pass, policy:pass, model:m:pass, test:unit:pass, repro:pass');
  assert.deepEqual(proof.checks.at(-1), { tool: 'policy', status: 'pass' });
});
