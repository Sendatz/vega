import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type {
  ExceptionReceipt, ExceptionTarget, GateProof, WorkEvent, WorkItem, WorkStore,
} from '../types.js';
import { createTaskException } from './task-exception.js';
import {
  applyGate, applyLanding, applyVerdict, defaultWorkStorePath, loadWorkStore, updateWorkStore,
} from './work.js';

const CREATED = '2020-01-01T00:00:00.000Z';
const SIGNED = '2020-01-02T00:00:00.000Z';
const RAN = '2020-01-02T00:30:00.000Z';
const LAST = '2020-01-02T00:59:59.999Z';
const EXPIRES = '2020-01-02T01:00:00.000Z';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);

const target: ExceptionTarget = {
  taskId: 'task-1', ownerId: 'ana', baseSha: BASE, headSha: HEAD, treeSha: 'd'.repeat(40),
  policyHash: 'e'.repeat(64), ruleId: 'ts/no-non-null-assertion', file: 'src/a dir ü/index.ts', line: 3, column: 7,
};

function sign(change: Partial<ExceptionTarget> = {}, signedAt = SIGNED): ExceptionReceipt {
  return createTaskException(
    { ...target, ...change },
    { signedBy: 'root-r', reason: 'Narrowed upstream.', proof: 'synthetic proof', expiresAt: EXPIRES },
    { rootSigningKey: 'synthetic-root-key', authorizedRoots: ['root-r'] },
    signedAt,
  );
}

const receipt = sign();

const plainProof: GateProof = {
  headSha: HEAD, treeSha: target.treeSha, baseSha: BASE, policyHash: target.policyHash,
  summary: 'policy:pass', checks: [{ tool: 'tsc', status: 'pass' }, { tool: 'policy', status: 'pass' }], ranAt: RAN,
};

const proof: GateProof = {
  ...plainProof,
  summary: 'policy:exception',
  checks: [{ tool: 'tsc', status: 'pass' }, { tool: 'policy', status: 'exception' }],
  exception: receipt,
};

const approval: WorkEvent = {
  at: SIGNED, from: 'in-progress', to: 'in-progress', cause: 'exception', exception: receipt,
};

const start: WorkItem = {
  id: 'task-1', title: 'Add flag', ownerId: 'ana', kind: 'change', stage: 'in-progress',
  binding: { ownership: 'vega', worktreeRoot: '/repo', branch: 'topic', baseRef: 'main', baseSha: BASE },
  rebases: 0, failedVerdicts: 0, reproAttempts: 0, createdAt: CREATED, updatedAt: CREATED,
  history: [{ at: CREATED, from: 'none', to: 'created', cause: 'add' }],
};

const approved: WorkItem = { ...start, history: [...start.history, approval] };
const passed = applyGate(approved, { passed: true, proof }, RAN);
const reviewed = applyVerdict(passed, {
  decision: 'pass', prRef: 'pr-1', verifierId: 'ben', headSha: HEAD, patchId: 'patch', recordedAt: LAST,
}, LAST);
const merged = applyLanding(reviewed, { prNumber: 1, mode: 'full', mergedAt: EXPIRES }, EXPIRES);
const lifecycle: readonly WorkItem[] = [passed, reviewed, merged];

function storeWith(item: unknown): unknown {
  return { version: 1, updatedAt: CREATED, nextSeq: 2, items: [item] };
}

function storeFile(t: TestContext, item: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'svega-work-proof-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = defaultWorkStorePath(dir);
  writeFileSync(path, JSON.stringify(storeWith(item)));
  return path;
}

async function assertAccepted(t: TestContext, item: unknown, label: string): Promise<void> {
  assert.deepEqual(await loadWorkStore(storeFile(t, item)), storeWith(item), label);
}

async function assertRejected(t: TestContext, item: unknown, label: string): Promise<void> {
  await assert.rejects(() => loadWorkStore(storeFile(t, item)), /Invalid work store:/, label);
}

async function assertRejectedAtEveryStage(t: TestContext, change: object, label: string): Promise<void> {
  for (const item of lifecycle) await assertRejected(t, { ...item, ...change }, `${label} at ${item.stage}`);
}

test('a recorded exception survives checks, review and merge long after it expired', async (t) => {
  await assertAccepted(t, approved, 'approved');
  for (const item of lifecycle) await assertAccepted(t, item, item.stage);
});

test('the store writer persists an exception pass', async (t) => {
  const path = storeFile(t, approved);
  await updateWorkStore(path, (store) => {
    const next: WorkStore = { ...store, items: [passed] };
    return { store: next, result: undefined };
  });
  assert.deepEqual((await loadWorkStore(path)).items, [passed]);
});

test('the check run time must fall inside the approval window', async (t) => {
  for (const ranAt of [SIGNED, LAST]) {
    await assertAccepted(t, { ...passed, gate: { ...proof, ranAt } }, ranAt);
  }
  for (const ranAt of ['2020-01-01T23:59:59.999Z', EXPIRES, '2030-01-01T00:00:00.000Z']) {
    await assertRejectedAtEveryStage(t, { gate: { ...proof, ranAt } }, ranAt);
  }
});

test('an exception proof must match its task and checked version', async (t) => {
  const changes: readonly Partial<ExceptionTarget>[] = [
    { taskId: 'task-2' }, { ownerId: 'cat' }, { baseSha: OTHER }, { headSha: OTHER },
    { treeSha: OTHER }, { policyHash: 'f'.repeat(64) },
  ];
  for (const change of changes) {
    const other = sign(change);
    const history = [...start.history, { ...approval, exception: other }, ...passed.history.slice(-1)];
    await assertRejected(t, { ...passed, gate: { ...proof, exception: other }, history }, JSON.stringify(change));
  }
  await assertRejectedAtEveryStage(t, { gate: { ...proof, baseSha: OTHER } }, 'proof base');
});

test('an exception proof needs exactly one built-in policy exception check', async (t) => {
  const policy = { tool: 'policy', status: 'exception' };
  const invalid: readonly (readonly unknown[])[] = [
    [],
    [{ tool: 'policy', status: 'pass' }],
    [{ tool: 'policy', status: 'skip' }],
    [{ tool: 'tsc', status: 'exception' }],
    [policy, policy],
    [policy, { tool: 'policy', status: 'pass' }],
    [policy, { tool: 'tsc', status: 'exception' }],
    [{ ...policy, customCheckId: 'custom' }],
  ];
  for (const checks of invalid) {
    await assertRejectedAtEveryStage(t, { gate: { ...proof, checks } }, JSON.stringify(checks));
  }
});

test('an exception check and its receipt cannot appear without each other', async (t) => {
  const { exception: _exception, ...bare } = proof;
  await assertRejectedAtEveryStage(t, { gate: bare }, 'missing receipt');
  for (const exception of [null, {}, 'yes', { ...receipt, extra: true }, { ...receipt, reason: 'edited' }]) {
    await assertRejectedAtEveryStage(t, { gate: { ...proof, exception } }, JSON.stringify(exception));
  }
});

test('an exception proof requires its history event immediately before the successful check', async (t) => {
  const [added, event, gate] = passed.history;
  assert.ok(added && event && gate);
  const later = sign({}, '2020-01-02T00:00:00.001Z');
  const stale: WorkEvent = { at: LAST, from: 'checks-passed', to: 'in-progress', cause: 'observed' };
  const failed: WorkEvent = { at: RAN, from: 'in-progress', to: 'in-progress', cause: 'gate' };
  const invalid: readonly (readonly WorkEvent[])[] = [
    [],
    [added, gate],
    [added, event],
    [added, gate, event],
    [added, event, failed, gate],
    [added, event, { ...gate, from: 'checks-passed' }],
    [added, event, gate, stale],
    [added, { ...event, at: later.signedAt, exception: later }, gate],
  ];
  for (const history of invalid) {
    await assertRejectedAtEveryStage(t, { history }, JSON.stringify(history.map((entry) => entry.cause)));
  }
});

test('exception history events are strictly shaped and bound to their task', async (t) => {
  const { exception: _exception, ...bare } = approval;
  const invalid: readonly unknown[] = [
    bare,
    { ...approval, exception: null },
    { ...approval, exception: { ...receipt, signature: 'x' } },
    { ...approval, cause: 'observed' },
    { ...approval, from: 'checks-passed' },
    { ...approval, to: 'checks-passed' },
    { ...approval, at: RAN },
    { ...approval, at: '2020-01-02T00:00:00Z' },
    { ...approval, exception: sign({ taskId: 'task-2' }) },
    { ...approval, exception: sign({ ownerId: 'cat' }) },
    { ...approval, exception: sign({ baseSha: OTHER }) },
  ];
  for (const event of invalid) {
    await assertRejected(t, { ...start, history: [...start.history, event] }, JSON.stringify(event));
  }
});

test('a failed check record cannot carry an exception receipt', async (t) => {
  const lastGate = { headSha: HEAD, failing: ['policy: 1 blocking finding'], ranAt: RAN };
  await assertAccepted(t, { ...start, lastGate }, 'plain failure');
  await assertRejected(t, { ...start, lastGate: { ...lastGate, exception: receipt } }, 'failure receipt');
});

test('passes without an exception stay loadable and unchanged', async (t) => {
  await assertAccepted(t, applyGate(start, { passed: true, proof: plainProof }, RAN), 'plain pass');
  await assertAccepted(t, applyGate(approved, { passed: true, proof: plainProof }, RAN), 'approval unused');
});
