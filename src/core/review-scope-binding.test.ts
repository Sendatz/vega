import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { GateProof, VerdictRecord, WorkItem, WorkObservation } from '../types.js';
import { candidateVerdict, findVerdict, landingVerdict } from './candidate-verdict.js';
import { makeScopeDecision, scopeTargetKey } from './scope-decision.js';
import {
  checkVerdictValidity, loadSharedVerdictLedger, loadSharedVerdictLedgerReadOnly, loadVerdictLedger, recordVerdict,
} from './verdict-ledger.js';
import {
  applyGate, applyVerdict, createWork, defaultWorkStorePath, emptyWorkStore, reconcile, scopeTargetForReview, withScopeReview,
} from './work.js';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const MOVED = 'c'.repeat(40);
const at = (hour: number) => `2026-01-01T0${hour}:00:00.000Z`;

function review(fields: Partial<VerdictRecord> = {}): VerdictRecord {
  return {
    prRef: '42', headSha: HEAD, baseSha: BASE, patchId: 'patch', deltaFingerprint: 'delta', policyHash: 'policy',
    ownerId: 'owner', verifierId: 'reviewer', decision: 'pass', summary: 'Reviewed', liveEvidence: ['observed'],
    gateSummary: 'ok', gateLoosening: [], recordedAt: at(2), ...fields,
  };
}

function seen(branchHeadSha: string): WorkObservation {
  return { worktreeExists: true, branchHeadSha, clean: true, remote: { available: false, reason: 'offline' } };
}

function checked(item: WorkItem, headSha: string, ranAt: string, overLimit: boolean): WorkItem {
  const proof: GateProof = {
    headSha, treeSha: 'tree', baseSha: BASE, policyHash: 'policy', summary: 'passed', checks: [], ranAt,
  };
  const scope = { baseSha: BASE, headSha, policyHash: 'policy', maxDiffLines: 1, changedLineCount: 5 };
  return applyGate(item, { passed: true, proof: withScopeReview(proof, overLimit ? scope : undefined) }, ranAt);
}

function reviewed(item: WorkItem, { prRef, headSha, patchId, recordedAt }: VerdictRecord): WorkItem {
  const target = scopeTargetForReview(item);
  const scoped = target === undefined ? {} : {
    scopeDecision: makeScopeDecision(target, scopeTargetKey(target), 'reviewer', 'approve', 'One coherent change'),
  };
  return applyVerdict(item, {
    decision: 'pass', prRef, verifierId: 'reviewer', headSha, patchId, recordedAt, ...scoped,
  }, recordedAt);
}

function approvedTask(record: VerdictRecord, overLimit: boolean): WorkItem {
  const created = createWork({
    title: 'Task', kind: 'change', ownerId: 'owner',
    binding: { ownership: 'vega', worktreeRoot: '/tmp/task', branch: 'svega/task-1', baseRef: 'refs/heads/main', baseSha: BASE },
  }, 'task-1', at(1));
  const started = reconcile(created, seen(HEAD), at(1)).item;
  return { ...reviewed(checked(started, HEAD, at(1), overLimit), record), pr: 42 };
}

async function load(
  t: TestContext, item: WorkItem, records: readonly VerdictRecord[],
): Promise<readonly VerdictRecord[]> {
  const root = mkdtempSync(join(tmpdir(), 'svega-scope-binding-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, 'verdicts.json');
  const stored = JSON.stringify(records);
  writeFileSync(ledger, stored);
  writeFileSync(defaultWorkStorePath(root), JSON.stringify({ ...emptyWorkStore(at(1)), nextSeq: 2, items: [item] }));
  const readOnly = await loadSharedVerdictLedgerReadOnly(ledger, []);
  const shared = await loadSharedVerdictLedger(ledger, []);
  assert.deepEqual(readOnly.records, shared.records);
  assert.equal(readFileSync(ledger, 'utf8'), stored);
  return shared.records;
}

function validity(record: VerdictRecord | undefined, currentHeadSha: string) {
  assert.ok(record);
  return checkVerdictValidity({
    record, currentHeadSha, currentPatchId: 'patch', currentBaseSha: BASE,
    currentDeltaFingerprint: 'delta', currentPolicyHash: 'policy',
  });
}

function selections(records: readonly VerdictRecord[], items: readonly WorkItem[], headSha: string) {
  const target = { prNumber: 42, headBranch: 'svega/task-1', headSha, patchId: 'patch' };
  return [candidateVerdict(records, items, 42, headSha), landingVerdict(records, items, target)];
}

test('an approved over-limit review authorizes only its reviewed commit through every task refresh', async (t) => {
  for (const prRef of ['42', '#42', 'work:task-1']) {
    const approved = approvedTask(review({ prRef }), true);
    const stale = reconcile(approved, seen(MOVED), at(3)).item;
    assert.equal(stale.stage, 'in-progress');
    const failed = applyGate(stale, { passed: false, failure: { headSha: MOVED, failing: ['unit'], ranAt: at(4) } }, at(4));
    for (const item of [approved, stale, checked(stale, MOVED, at(4), false), checked(stale, MOVED, at(4), true), failed]) {
      const records = await load(t, item, [review({ prRef })]);
      const [record] = records;
      assert.equal(record?.scopeBound, true);
      assert.equal(validity(record, HEAD).valid, true);
      const moved = validity(record, MOVED);
      assert.deepEqual([moved.valid, moved.carriedByPatchId], [false, false]);
      assert.match(moved.reason, /over-limit scope for its reviewed commit only/);
      assert.deepEqual(selections(records, [item], MOVED), [undefined, undefined]);
      assert.equal(findVerdict(records, prRef), record);
      if (item === approved) assert.deepEqual(selections(records, [item], HEAD), [record, record]);
    }
  }
});

test('an ordinary task review still carries to an equivalent patch', async (t) => {
  for (const prRef of ['42', 'work:task-1']) {
    const item = approvedTask(review({ prRef }), false);
    const records = await load(t, item, [review({ prRef })]);
    assert.deepEqual(records, [review({ prRef })]);
    assert.equal(validity(records[0], MOVED).carriedByPatchId, true);
    assert.deepEqual(selections(records, [item], MOVED), [records[0], records[0]]);
  }
});

test('only reviews of the same task, owner, reviewer, base and head inherit the scope binding', async (t) => {
  const item = approvedTask(review(), true);
  const cases: readonly (readonly [Partial<VerdictRecord>, boolean])[] = [
    [{}, true], [{ prRef: 'work:w1' }, true], [{ decision: 'pass-notes' }, true], [{ policyHash: 'changed' }, true],
    [{ prRef: '43' }, false], [{ prRef: 'work:task-2' }, false], [{ prRef: 'work:task-10' }, false],
    [{ verifierId: 'reviewer2' }, false], [{ ownerId: 'owner2' }, false],
    [{ baseSha: MOVED }, false], [{ headSha: MOVED }, false], [{ decision: 'fail' }, false],
  ];
  for (const [fields, bound] of cases) {
    const stored = review(fields);
    assert.deepEqual(await load(t, item, [stored]), [bound ? { ...stored, scopeBound: true } : stored]);
  }
});

test('a fresh review follows its own scope and leaves the earlier approval bound', async (t) => {
  const stale = reconcile(approvedTask(review(), true), seen(MOVED), at(3)).item;
  const earlier = review({ prRef: 'work:task-1' });

  const ordinary = review({ recordedAt: at(5) });
  const relaxed = await load(t, reviewed(checked(stale, HEAD, at(4), false), ordinary), [ordinary, earlier]);
  assert.deepEqual(relaxed, [ordinary, { ...earlier, scopeBound: true }]);
  assert.deepEqual(relaxed.map((record) => validity(record, MOVED).valid), [true, false]);

  const fresh = review({ headSha: MOVED, recordedAt: at(5) });
  const item = reviewed(checked(stale, MOVED, at(4), true), fresh);
  const records = await load(t, item, [fresh, earlier]);
  assert.deepEqual(records.map((record) => validity(record, MOVED).valid), [true, false]);
  assert.deepEqual(selections(records, [item], MOVED), [records[0], records[0]]);
  assert.equal(validity(records[0], HEAD).valid, false);
});

test('selection never carries a bound review, widens an ambiguous choice or hides a refusal', () => {
  const bound = review({ scopeBound: true });
  const unrelated = review({ prRef: '44' });
  const land = (records: readonly VerdictRecord[], headSha: string, prNumber = 7) =>
    landingVerdict(records, [], { prNumber, headBranch: 'other', headSha, patchId: 'patch' });
  assert.equal(land([bound], MOVED), undefined);
  assert.equal(land([bound], HEAD), bound);
  assert.equal(land([unrelated], MOVED), unrelated);
  assert.equal(land([bound, unrelated], MOVED), undefined);

  const refusal = review({ prRef: '#42', decision: 'fail' });
  assert.equal(land([bound, refusal], MOVED, 42), refusal);
  const fresh = review({ prRef: '#42', headSha: MOVED });
  assert.deepEqual(selections([bound, fresh], [], MOVED), [fresh, fresh]);
});

test('a computed scope binding is neither recorded nor accepted from storage', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'svega-scope-binding-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, 'verdicts.json');
  const computed = review({ scopeBound: true });
  await assert.rejects(recordVerdict(ledger, computed), /scopeBound is derived/);
  assert.deepEqual(await loadVerdictLedger(ledger), []);
  writeFileSync(ledger, JSON.stringify([computed]));
  await assert.rejects(loadSharedVerdictLedgerReadOnly(ledger, []), /Invalid verdict ledger/);
  await assert.rejects(loadSharedVerdictLedger(ledger, []), /Invalid verdict ledger/);
});
