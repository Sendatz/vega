import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { VerdictRecord } from '../types.js';
import { candidateVerdict, findVerdict } from './candidate-verdict.js';
import {
  checkVerdictValidity, hasRejectedTaskChange, loadSharedVerdictLedger, loadSharedVerdictLedgerReadOnly, loadVerdictLedger,
  recordVerdict,
} from './verdict-ledger.js';
import { createWork, defaultWorkStorePath, emptyWorkStore } from './work.js';

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T01:00:00.000Z';
const HEAD = 'b'.repeat(40);
const REJECTED = { headSha: 'c'.repeat(40), treeSha: 'd'.repeat(40), deltaFingerprint: `v2:${'e'.repeat(64)}` };

function review(prRef: string, fields: Partial<VerdictRecord> = {}): VerdictRecord {
  return {
    prRef, headSha: HEAD, baseSha: 'base', patchId: 'patch', ownerId: 'owner', verifierId: 'reviewer', decision: 'pass',
    summary: 'Reviewed', liveEvidence: ['observed'], gateSummary: 'ok', gateLoosening: [], recordedAt: T0, ...fields,
  };
}

const retire = (prRef: string) => ({ prRef, headSha: HEAD, recordedAt: T0 });

function seed(
  t: TestContext, records: readonly VerdictRecord[], retiredReviews: unknown, legacyRecords: readonly VerdictRecord[] = [],
) {
  const root = mkdtempSync(join(tmpdir(), 'svega-retired-reviews-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, 'verdicts.json');
  const legacy = [{ root, ledger: join(root, 'legacy', 'old', 'verdicts.json') }];
  const task = createWork({
    title: 'Task', kind: 'change', ownerId: 'owner',
    binding: { ownership: 'vega', worktreeRoot: '/tmp/task', branch: 'svega/task-1', baseRef: 'refs/heads/main', baseSha: 'a'.repeat(40) },
  }, 'task-1', T0);
  const event = { at: T1, from: 'review-passed', to: 'in-progress', cause: 'gate', retiredReviews };
  const write = (path: string, value: unknown) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  };
  write(ledger, records);
  write(join(root, 'legacy', 'old', 'verdicts.json'), legacyRecords);
  write(defaultWorkStorePath(root), { ...emptyWorkStore(T0), nextSeq: 2, items: [{ ...task, history: [event] }] });
  return { ledger, legacy };
}

test('both shared loaders retire the named approvals and keep stored history, refusals and unrelated reviews', async (t) => {
  const stored = [review('work:task-1', { rejectionHistory: [REJECTED] }), review('43'), review('44', { decision: 'fail' })];
  const legacyReview = review('#42');
  const { ledger, legacy } = seed(t, stored, ['work:task-1', '#42', '44'].map(retire), [legacyReview]);
  for (const load of [loadSharedVerdictLedgerReadOnly, loadSharedVerdictLedger, loadSharedVerdictLedger]) {
    const { records } = await load(ledger, legacy);
    const valid = records.map((record) => checkVerdictValidity({ record, currentHeadSha: HEAD, currentPatchId: 'patch' }).valid);
    assert.deepEqual(records.map(({ prRef, retired }, index) => [prRef, retired, valid[index]]), [
      ['work:task-1', true, false], ['43', undefined, true], ['44', undefined, false], ['#42', true, false],
    ]);
    const linked = { id: 'task-1', pr: 42, verdict: { prRef: 'work:task-1', headSha: HEAD } };
    assert.equal(candidateVerdict(records, [linked], 42, HEAD), undefined);
    assert.equal(hasRejectedTaskChange(records, '42', { candidate: REJECTED, taskId: 'task-1', linkedPr: 42 }), true);
  }
  assert.deepEqual(await loadVerdictLedger(ledger), [...stored, legacyReview]);
});

test('a new review of the original commit stays live and malformed retirement data is refused', async (t) => {
  const renewed = review('42', { recordedAt: T1 });
  const fresh = seed(t, [renewed], [retire('42'), { ...retire('42'), headSha: 'f'.repeat(40), recordedAt: T1 }]);
  const { records } = await loadSharedVerdictLedgerReadOnly(fresh.ledger, fresh.legacy);
  assert.deepEqual(records, [renewed]);
  assert.deepEqual(candidateVerdict(records, [], 42, HEAD), renewed);
  for (const malformed of ['42', null, [null], [{ prRef: '42' }], [{ ...retire('42'), recordedAt: 1 }]]) {
    const { ledger, legacy } = seed(t, [renewed], malformed);
    await assert.rejects(loadSharedVerdictLedgerReadOnly(ledger, legacy), /Invalid retired reviews/);
    await assert.rejects(loadSharedVerdictLedger(ledger, legacy), /Invalid retired reviews/);
  }
});

test('a retired approval never hides a live decision under the other PR reference form', async (t) => {
  for (const [stale, current] of [['42', '#42'], ['#42', '42']] as const) {
    for (const decision of ['pass', 'fail'] as const) {
      const live = review(current, { decision, recordedAt: T1 });
      const { ledger, legacy } = seed(t, [review(stale), live], [retire(stale)]);
      const { records } = await loadSharedVerdictLedgerReadOnly(ledger, legacy);
      assert.deepEqual(findVerdict(records, '42'), live);
      assert.deepEqual(findVerdict(records, '#42'), live);
      assert.deepEqual(candidateVerdict(records, [], 42, HEAD), live);
    }
    const { ledger, legacy } = seed(t, [review(stale)], [retire(stale)]);
    const { records } = await loadSharedVerdictLedgerReadOnly(ledger, legacy);
    assert.equal(findVerdict(records, current)?.retired, true);
    assert.equal(candidateVerdict(records, [], 42, HEAD), undefined);
  }
});

test('a computed retired flag is neither recorded nor accepted from storage', async (t) => {
  const { ledger, legacy } = seed(t, [], []);
  const computed = { ...review('42'), retired: true as const };
  await assert.rejects(recordVerdict(ledger, computed), /retired is derived/);
  assert.deepEqual(await loadVerdictLedger(ledger), []);
  const forged = seed(t, [review('42', { decision: 'fail', retired: true })], []);
  await assert.rejects(loadSharedVerdictLedgerReadOnly(forged.ledger, legacy), /Invalid verdict ledger/);
});
