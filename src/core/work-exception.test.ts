import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ExceptionTarget, GateProof, VerdictAuthPolicy, WorkEvent, WorkItem } from '../types.js';
import { exceptionTargetId } from './task-exception-target.js';
import { createTaskException } from './task-exception.js';
import { appendTaskException, pendingTaskException } from './work-exception.js';
import { applyGate, defaultWorkStorePath, loadWorkStore, updateWorkStore } from './work.js';

const CREATED = '2030-01-01T00:00:00.000Z';
const RAN = '2030-01-01T01:00:00.000Z';
const RECORDED = '2030-01-01T01:00:00.001Z';
const SIGNED = '2030-01-01T02:00:00.000Z';
const LATER = '2030-01-01T03:00:00.000Z';
const LAST = '2030-01-01T23:59:59.999Z';
const EXPIRES = '2030-01-02T00:00:00.000Z';
const AFTER = '2030-01-02T00:00:00.001Z';
const NEXT_EXPIRES = '2030-01-03T00:00:00.000Z';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);

const target: ExceptionTarget = {
  taskId: 'task-1', ownerId: 'ana', baseSha: BASE, headSha: HEAD, treeSha: 'd'.repeat(40),
  policyHash: 'e'.repeat(64), ruleId: 'ts/no-non-null-assertion', file: 'src/a dir ü/index.ts', line: 3, column: 7,
};
const targetId = exceptionTargetId(target);
const auth: VerdictAuthPolicy = { rootSigningKey: 'synthetic-root-key', authorizedRoots: ['root-r', 'root-s', 'ana'] };
const approval = { signedBy: 'root-r', reason: 'Narrowed upstream.', proof: 'synthetic proof', expiresAt: EXPIRES };

const start: WorkItem = {
  id: 'task-1', title: 'Add flag', ownerId: 'ana', kind: 'change', stage: 'in-progress',
  binding: { ownership: 'vega', worktreeRoot: '/repo', branch: 'topic', baseRef: 'main', baseSha: BASE },
  rebases: 0, failedVerdicts: 0, reproAttempts: 0, createdAt: CREATED, updatedAt: CREATED,
  history: [{ at: CREATED, from: 'none', to: 'created', cause: 'add' }],
};

const failure = { headSha: HEAD, failing: ['policy: 1 blocking finding'], exceptionTarget: target, ranAt: RAN };
const failed = applyGate(start, { passed: false, failure }, RECORDED);
const approved = appendTaskException(failed, targetId, approval, auth, SIGNED);
const running: WorkItem = { ...approved, activeRun: { kind: 'gate', pid: 1, token: 'run', startedAt: LATER } };
const receipt = createTaskException(target, approval, auth, SIGNED);

function withHistory(item: WorkItem, ...events: readonly WorkEvent[]): WorkItem {
  return { ...item, history: [...item.history, ...events] };
}

function inProgress(item: WorkItem) {
  assert.ok(item.stage === 'in-progress' && item.lastGate !== undefined);
  return item;
}

function refuses(item: WorkItem, label: string, id = targetId, change: object = {}, now = SIGNED, policy = auth): void {
  assert.throws(() => appendTaskException(item, id, { ...approval, ...change }, policy, now), Error, label);
}

async function storedRoundtrip(t: TestContext, item: WorkItem): Promise<WorkItem> {
  const dir = mkdtempSync(join(tmpdir(), 'svega-work-exception-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = defaultWorkStorePath(dir);
  writeFileSync(path, JSON.stringify({ version: 1, updatedAt: CREATED, nextSeq: 2, items: [start] }));
  await updateWorkStore(path, (store) => ({ store: { ...store, items: [item] }, result: undefined }));
  const [loaded] = (await loadWorkStore(path)).items;
  assert.ok(loaded);
  return loaded;
}

test('appends one approval event and keeps everything else', () => {
  const before = structuredClone(failed);
  const next = appendTaskException(failed, targetId, approval, auth, SIGNED);
  assert.deepEqual(failed, before);
  assert.deepEqual(next, {
    ...failed,
    updatedAt: SIGNED,
    history: [...failed.history, { at: SIGNED, from: 'in-progress', to: 'in-progress', cause: 'exception', exception: receipt }],
  });
});

test('accepts an approval at the instant the check ran and was recorded', () => {
  assert.equal(appendTaskException(failed, targetId, approval, auth, RECORDED).updatedAt, RECORDED);
});

test('the approval survives the work store and is pending, also while its recheck runs', async (t) => {
  for (const item of [approved, running]) {
    const loaded = await storedRoundtrip(t, item);
    assert.deepEqual(loaded, item);
    for (const now of [SIGNED, LAST]) assert.deepEqual(pendingTaskException(loaded, target, auth, now), receipt, now);
  }
});

test('an identical repeat changes nothing and a different active approval is refused', () => {
  assert.equal(appendTaskException(approved, targetId, { ...approval }, auth, LAST), approved);
  for (const change of [{ signedBy: 'root-s' }, { reason: 'Other.' }, { proof: 'other' }, { expiresAt: NEXT_EXPIRES }]) {
    refuses(approved, JSON.stringify(change), targetId, change, LATER);
  }
  refuses(approved, 'extra key', targetId, { global: true }, LATER);
  refuses(approved, 'rotated key', targetId, {}, LATER, { ...auth, rootSigningKey: 'rotated-synthetic-key' });
});

test('an expired approval can be replaced, from its cutoff on', () => {
  refuses(approved, 'still active', targetId, { expiresAt: NEXT_EXPIRES }, LAST);
  for (const now of [EXPIRES, AFTER]) {
    const next = appendTaskException(approved, targetId, { ...approval, expiresAt: NEXT_EXPIRES }, auth, now);
    assert.equal(next.history.length, approved.history.length + 1);
    assert.equal(pendingTaskException(next, target, auth, now)?.signedAt, now);
  }
  refuses(approved, 'repeat after expiry', targetId, {}, EXPIRES);
});

test('refuses an active run of either kind', () => {
  for (const kind of ['gate', 'repro'] as const) {
    const activeRun = { kind, pid: 1, token: 'run', startedAt: LATER };
    refuses({ ...failed, activeRun }, `${kind} before approval`, targetId, {}, LATER);
    refuses({ ...approved, activeRun }, `${kind} on repeat`, targetId, {}, LATER);
  }
  assert.equal(pendingTaskException({ ...approved, activeRun: { kind: 'repro', pid: 1, token: 'run', startedAt: LATER } }, target, auth, LATER), undefined);
});

test('refuses a wrong target, task, head, stage or history', () => {
  const item = inProgress(failed);
  const gate = item.lastGate;
  assert.ok(gate);
  const sibling = { ...target, file: 'other/a dir ü/index.ts' };
  refuses(item, 'sibling file', exceptionTargetId(sibling));
  refuses(item, 'blank id', '');
  const { lastGate: _lastGate, ...noGate } = item;
  const { exceptionTarget: _target, ...bare } = gate;
  const invalid: Readonly<Record<string, WorkItem>> = {
    'no gate': noGate,
    'no target': { ...item, lastGate: bare },
    'gate head': { ...item, lastGate: { ...gate, headSha: OTHER } },
    'task id': { ...item, id: 'task-2' },
    owner: { ...item, ownerId: 'cat' },
    base: { ...item, binding: { ...item.binding, baseSha: OTHER } },
    stage: { ...start, stage: 'created' },
    'no history': { ...item, history: [] },
    'observed after failure': withHistory(item, { at: SIGNED, from: 'in-progress', to: 'in-progress', cause: 'observed' }),
    'verdict after failure': withHistory(item, { at: SIGNED, from: 'checks-passed', to: 'in-progress', cause: 'verdict' }),
  };
  for (const [label, value] of Object.entries(invalid)) {
    refuses(value, label);
    assert.equal(pendingTaskException(withHistory(value, ...approved.history.slice(-1)), target, auth, LATER), undefined, label);
  }
});

test('refuses time reversal', () => {
  const item = inProgress(failed);
  for (const now of [CREATED, RAN, 'yesterday', '']) refuses(item, now, targetId, {}, now);
  assert.ok(item.lastGate);
  refuses({ ...item, lastGate: { ...item.lastGate, ranAt: LATER } }, 'before gate ran');
  refuses({ ...item, updatedAt: LATER }, 'before last update');
  refuses(approved, 'before prior approval', targetId, {}, RECORDED);
});

test('refuses malformed or unauthorized approvals', () => {
  for (const change of [
    { signedBy: 'ana' }, { signedBy: 'root-x' }, { reason: ' ' }, { proof: '' }, { expiresAt: SIGNED }, { global: true },
  ]) refuses(failed, JSON.stringify(change), targetId, change);
  for (const policy of [{}, { ...auth, rootSigningKey: ' ' }, { ...auth, authorizedRoots: [] }]) {
    refuses(failed, JSON.stringify(policy), targetId, {}, SIGNED, policy);
  }
  assert.throws(() => appendTaskException(failed, targetId, approval, undefined, SIGNED), /root/iu);
});

test('nothing is pending when the approval is stale, altered, revoked or not last', () => {
  assert.equal(pendingTaskException(failed, target, auth, SIGNED), undefined);
  for (const now of [RECORDED, EXPIRES, 'yesterday']) assert.equal(pendingTaskException(approved, target, auth, now), undefined, now);
  for (const policy of [undefined, { ...auth, rootSigningKey: 'rotated-synthetic-key' }, { ...auth, authorizedRoots: ['root-s'] }]) {
    assert.equal(pendingTaskException(approved, target, policy, LATER), undefined, JSON.stringify(policy));
  }
  for (const change of [{ headSha: OTHER }, { treeSha: OTHER }, { policyHash: 'f'.repeat(64) }, { line: 4 }]) {
    assert.equal(pendingTaskException(approved, { ...target, ...change }, auth, LATER), undefined, JSON.stringify(change));
  }
  const event = approved.history.at(-1);
  assert.ok(event);
  const tampered: readonly WorkEvent[] = [
    { ...event, exception: { ...receipt, reason: 'edited' } },
    { ...event, at: LATER },
    { ...event, from: 'checks-passed' },
    { ...event, to: 'checks-passed' },
  ];
  for (const last of tampered) {
    const item = { ...approved, history: [...failed.history, last] };
    assert.equal(pendingTaskException(item, target, auth, LATER), undefined, JSON.stringify(last));
  }
  const observed = withHistory(approved, { at: LATER, from: 'in-progress', to: 'in-progress', cause: 'observed' });
  assert.equal(pendingTaskException(observed, target, auth, LATER), undefined);
  const early = createTaskException(target, approval, auth, CREATED);
  const predated = withHistory(failed, { ...event, at: CREATED, exception: early });
  assert.equal(pendingTaskException(predated, target, auth, LATER), undefined);
});

test('the next terminal check consumes the approval, passing or failing', async (t) => {
  const proof: GateProof = {
    headSha: HEAD, treeSha: target.treeSha, baseSha: BASE, policyHash: target.policyHash,
    summary: 'policy:exception', checks: [{ tool: 'policy', status: 'exception' }], exception: receipt, ranAt: LATER,
  };
  const passed = applyGate(approved, { passed: true, proof }, LATER);
  assert.deepEqual(await storedRoundtrip(t, passed), passed);
  const failedAgain = applyGate(approved, { passed: false, failure: { ...failure, ranAt: LATER } }, LATER);
  for (const item of [passed, failedAgain]) assert.equal(pendingTaskException(item, target, auth, LATER), undefined, item.stage);
  const renewed = appendTaskException(failedAgain, targetId, approval, auth, LATER);
  assert.equal(pendingTaskException(renewed, target, auth, LATER)?.signedAt, LATER);
});

test('an approval on one task is independent of another', () => {
  const otherTarget = { ...target, taskId: 'task-2' };
  const other = applyGate({ ...start, id: 'task-2' }, { passed: false, failure: { ...failure, exceptionTarget: otherTarget } }, RECORDED);
  refuses(other, 'foreign target id');
  assert.equal(pendingTaskException(other, otherTarget, auth, LATER), undefined);
  assert.equal(pendingTaskException(approved, otherTarget, auth, LATER), undefined);
  const next = appendTaskException(other, exceptionTargetId(otherTarget), approval, auth, SIGNED);
  assert.equal(pendingTaskException(next, otherTarget, auth, LATER)?.target.taskId, 'task-2');
  assert.deepEqual(pendingTaskException(approved, target, auth, LATER), receipt);
});
