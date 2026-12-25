import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { GateProof, VerdictRecord, WorkItem, WorkObservation } from '../types.js';
import { candidateVerdict, landingVerdict } from './candidate-verdict.js';
import { makeScopeDecision, scopeTargetKey } from './scope-decision.js';
import {
  checkVerdictValidity, hasRejectedTaskChange, loadSharedVerdictLedger, loadSharedVerdictLedgerReadOnly, loadVerdictLedger,
  recordTaskVerdict, recordVerdict,
} from './verdict-ledger.js';
import {
  applyGate, applyVerdict, createWork, defaultWorkStorePath, emptyWorkStore, reconcile, scopeTargetForReview, withScopeReview,
} from './work.js';

type ReceiptInput = Parameters<typeof recordTaskVerdict>[1];

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const MOVED = 'c'.repeat(40);
const NEXT = 'd'.repeat(40);
const TREE = 'e'.repeat(40);
const DELTA = `v2:${'1'.repeat(64)}`;
const FIRST = 'task-1:11111111-1111-4111-8111-111111111111';
const SECOND = 'task-1:22222222-2222-4222-8222-222222222222';
const THIRD = 'task-1:33333333-3333-4333-8333-333333333333';
const ALL = [true, true, true, true];
const NONE = [false, false, false, false];
const at = (hour: number) => `2026-01-01T0${hour}:00:00.000Z`;

const RECEIPT: ReceiptInput = {
  prRef: '42', headSha: HEAD, baseSha: BASE, patchId: 'patch', deltaFingerprint: DELTA, policyHash: 'policy',
  ownerId: 'owner', verifierId: 'reviewer', decision: 'pass', summary: 'Reviewed', liveEvidence: ['observed'],
  gateSummary: 'ok', gateLoosening: [],
};

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'svega-task-review-commit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, 'verdicts.json');
  const save = (...items: readonly unknown[]) => writeFileSync(
    defaultWorkStorePath(root), JSON.stringify({ ...emptyWorkStore(at(1)), nextSeq: 2, items }),
  );
  const load = async () => {
    const { records } = await loadSharedVerdictLedgerReadOnly(ledger, []);
    assert.deepEqual((await loadSharedVerdictLedger(ledger, [])).records, records);
    return records;
  };
  const record = (fields: Partial<ReceiptInput> = {}, treeSha = TREE) =>
    recordTaskVerdict(ledger, { ...RECEIPT, ...fields }, { taskId: 'task-1', treeSha });
  return { ledger, save, load, record };
}

function seen(branchHeadSha: string): WorkObservation {
  return { worktreeExists: true, branchHeadSha, clean: true, remote: { available: false, reason: 'offline' } };
}

function checked(item: WorkItem, overLimit: boolean): WorkItem {
  const proof: GateProof = {
    headSha: HEAD, treeSha: TREE, baseSha: BASE, policyHash: 'policy', summary: 'passed', checks: [], ranAt: at(2),
  };
  const scope = { baseSha: BASE, headSha: HEAD, policyHash: 'policy', maxDiffLines: 1, changedLineCount: 5 };
  return applyGate(item, { passed: true, proof: withScopeReview(proof, overLimit ? scope : undefined) }, at(2));
}

function pendingTask(overLimit = false, id = 'task-1'): WorkItem {
  const created = createWork({
    title: 'Task', kind: 'change', ownerId: 'owner',
    binding: { ownership: 'vega', worktreeRoot: '/tmp/task', branch: 'svega/task-1', baseRef: 'refs/heads/main', baseSha: BASE },
  }, id, at(1));
  return { ...checked(reconcile(created, seen(HEAD), at(1)).item, overLimit), pr: 42 };
}

function approve(item: WorkItem, record: VerdictRecord): WorkItem {
  const { prRef, verifierId, headSha, patchId, recordedAt, approvalId } = record;
  const target = scopeTargetForReview(item);
  return applyVerdict(item, {
    decision: 'pass', prRef, verifierId, headSha, patchId, recordedAt,
    ...(approvalId === undefined ? {} : { approvalId }),
    ...(target === undefined ? {} : {
      scopeDecision: makeScopeDecision(target, scopeTargetKey(target), verifierId, 'approve', 'One coherent change'),
    }),
  }, recordedAt);
}

function validity(record: VerdictRecord, currentHeadSha: string) {
  return checkVerdictValidity({
    record, currentHeadSha, currentPatchId: 'patch', currentBaseSha: BASE,
    currentDeltaFingerprint: DELTA, currentPolicyHash: 'policy',
  });
}

function permitted(records: readonly VerdictRecord[], item: WorkItem, headSha: string): readonly boolean[] {
  const target = { headSha, patchId: 'patch' };
  return [
    candidateVerdict(records, [item], 42, headSha) !== undefined,
    landingVerdict(records, [item], { ...target, prNumber: 42, headBranch: 'svega/task-1' }) !== undefined,
    landingVerdict(records, [], { ...target, prNumber: 7, headBranch: 'other' }) !== undefined,
    records.some((record) => validity(record, headSha).valid),
  ];
}

test('a receipt authorizes nothing until its own task approval is saved, then keeps its ordinary or scoped reach', async (t) => {
  for (const overLimit of [false, true]) {
    const { ledger, save, load, record } = workspace(t);
    const pending = pendingTask(overLimit);
    save(pending);
    const receipt = await record({ approvalId: FIRST });
    const interrupted = await load();
    assert.deepEqual(interrupted, [{ ...receipt, retired: 'unsaved' }]);
    for (const head of [HEAD, MOVED]) assert.deepEqual(permitted(interrupted, pending, head), NONE);
    assert.match(interrupted.map((entry) => validity(entry, HEAD).reason).join(), /task never saved this review/);

    const saved = approve(pending, receipt);
    save(saved);
    const complete = await load();
    assert.deepEqual(complete, [overLimit ? { ...receipt, scopeBound: true } : receipt]);
    assert.deepEqual(permitted(complete, saved, HEAD), ALL);
    assert.deepEqual(permitted(complete, saved, MOVED), overLimit ? NONE : ALL);

    const carry = { valid: true, carriedByPatchId: true, reason: 'carried' };
    const moved = reconcile(saved, { ...seen(MOVED), verdictValid: carry }, at(9)).item;
    save(moved);
    assert.deepEqual(permitted(await load(), moved, NEXT), overLimit ? NONE : ALL);
    assert.deepEqual(await loadVerdictLedger(ledger), [receipt]);
  }
});

test('an earlier saved approval never covers a later interrupted review of the same content', async (t) => {
  const { save, load, record } = workspace(t);
  const saved = approve(pendingTask(), await record({ approvalId: FIRST }));
  const withdrawn = { valid: false, carriedByPatchId: false, reason: 'Policy changed' };
  const rechecked = checked(reconcile(saved, { ...seen(HEAD), verdictValid: withdrawn }, at(9)).item, false);
  save(rechecked);
  assert.deepEqual(permitted(await load(), rechecked, HEAD), ALL);

  await record({ approvalId: SECOND });
  const interrupted = await load();
  for (const head of [HEAD, MOVED]) assert.deepEqual(permitted(interrupted, rechecked, head), NONE);

  const retried = approve(rechecked, await record({ approvalId: THIRD }));
  save(retried);
  const recovered = await load();
  for (const head of [HEAD, MOVED]) assert.deepEqual(permitted(recovered, retried, head), ALL);
  assert.deepEqual(retried.history.flatMap(({ approvalId }) => approvalId ?? []), [FIRST, THIRD]);
});

test('an interrupted receipt stays refused under another reference while unrelated and older reviews keep working', async (t) => {
  const { ledger, save, load, record } = workspace(t);
  const pending = pendingTask();
  save(pending);
  const receipt = await record({ approvalId: FIRST });
  await recordVerdict(ledger, { ...receipt, prRef: 'work:task-1' });
  const unrelated = await recordVerdict(ledger, { ...RECEIPT, prRef: '99' });
  const records = await load();
  assert.deepEqual(records.map(({ prRef, retired }) => [prRef, retired]), [
    ['42', 'unsaved'], ['work:task-1', 'unsaved'], ['99', undefined],
  ]);
  const target = { headSha: HEAD, patchId: 'patch' };
  assert.equal(candidateVerdict(records, [pending], 42, HEAD), undefined);
  assert.equal(landingVerdict(records, [pending], { ...target, prNumber: 42, headBranch: 'svega/task-1' }), undefined);
  assert.deepEqual(landingVerdict(records, [], { ...target, prNumber: 7, headBranch: 'other' }), unrelated);

  const older = workspace(t);
  const legacy = await older.record();
  const approved = approve(pending, legacy);
  assert.equal(approved.history.some((event) => 'approvalId' in event) || 'approvalId' in legacy, false);
  for (const item of [pending, approved]) {
    older.save(item);
    assert.deepEqual(await older.load(), [legacy]);
  }
});

test('an approval event copied onto another task never stands in for the missing one', async (t) => {
  for (const [ownId, otherId] of [['task-1', 'task-10'], ['w1', 'w10']] as const) {
    const { ledger, save, load, record } = workspace(t);
    const pending = pendingTask(false, ownId);
    const receipt = await record({ approvalId: FIRST.replace('task-1', ownId) });
    const saved = approve(pending, receipt);
    const otherReceipt = await recordVerdict(ledger, {
      ...RECEIPT, prRef: '71', patchId: 'other', approvalId: SECOND.replace('task-1', otherId),
    });
    const other = approve({ ...pendingTask(false, otherId), pr: 71 }, otherReceipt);
    const borrowed: WorkItem = { ...other, history: [...other.history, ...saved.history.slice(-1)] };

    for (const [own, neighbour, approved] of [
      [pending, other, false], [pending, borrowed, false], [saved, borrowed, true],
    ] as const) {
      const items = [own, neighbour];
      save(...items);
      const records = await load();
      assert.deepEqual(records.map(({ prRef, retired }) => [prRef, retired]), [
        ['42', approved ? undefined : 'unsaved'], ['71', undefined],
      ]);
      const expected = approved ? receipt : undefined;
      for (const headSha of [HEAD, MOVED]) {
        const target = { prNumber: 42, headBranch: 'svega/task-1', headSha, patchId: 'patch' };
        assert.deepEqual(candidateVerdict(records, items, 42, headSha), expected);
        assert.deepEqual(landingVerdict(records, items, target), expected);
      }
      assert.deepEqual(candidateVerdict(records, items, 71, HEAD), otherReceipt);
    }
  }
});

test('an interrupted approval keeps the refusals recorded before it', async (t) => {
  const { load, record } = workspace(t);
  await record({ decision: 'fail' });
  await record({ headSha: MOVED, patchId: 'other', deltaFingerprint: `v2:${'2'.repeat(64)}`, approvalId: FIRST }, 'f'.repeat(40));
  const candidate = { headSha: HEAD, treeSha: TREE, deltaFingerprint: DELTA };
  assert.equal(hasRejectedTaskChange(await load(), '42', { candidate, taskId: 'task-1' }), true);
  await assert.rejects(record({ approvalId: SECOND }), /already rejected/);
});

test('approval identifiers are bound by the receipt digest and malformed or misplaced ones are refused', async (t) => {
  const { ledger, save, load, record } = workspace(t);
  await assert.rejects(record({ approvalId: 'guess' }), /approvalId must be a random UUID/);
  assert.deepEqual(await loadVerdictLedger(ledger), []);
  const receipt = await record({ approvalId: FIRST });
  const { approvalId: _removed, ...stripped } = receipt;
  assert.match(validity(stripped, HEAD).reason, /Receipt digest does not match/);

  const saved = approve(pendingTask(), receipt);
  const withId = (stage: string, approvalId: unknown) => ({
    ...saved, history: saved.history.map((event) => event.to === stage ? { ...event, approvalId } : event),
  });
  const malformed = ['', 'guess', FIRST.replace('task-1:', ''), null, 1];
  for (const item of [withId('checks-passed', FIRST), ...malformed.map((id) => withId('review-passed', id))]) {
    save(item);
    await assert.rejects(load(), /Invalid work store/);
  }
  save(saved);
  writeFileSync(ledger, JSON.stringify([{ ...receipt, approvalId: null }]));
  await assert.rejects(load(), /Invalid verdict ledger/);
});
