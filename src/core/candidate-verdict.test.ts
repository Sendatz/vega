import assert from 'node:assert/strict';
import test from 'node:test';
import type { VerdictRecord, WorkVerdictRef } from '../types.js';
import { candidateVerdict, landingVerdict } from './candidate-verdict.js';

const head = 'a'.repeat(40);
const earlier = 'b'.repeat(40);
const recordedAt = '2026-01-02T00:00:00.000Z';

function review(prRef: string, fields: Partial<VerdictRecord> = {}): VerdictRecord {
  return {
    prRef, headSha: head, baseSha: 'base', patchId: 'patch', ownerId: 'builder', verifierId: 'reviewer',
    decision: 'pass', summary: 'Reviewed', liveEvidence: ['observed'], gateSummary: 'ok', gateLoosening: [],
    recordedAt, ...fields,
  };
}

function task(id: string, headSha = head) {
  const verdict: WorkVerdictRef = {
    prRef: `work:${id}`, headSha, verifierId: 'reviewer', decision: 'pass', patchId: 'stored', recordedAt,
  };
  return { id, pr: 7, verdict };
}

function expectChoice(
  expected: VerdictRecord | undefined, records: readonly VerdictRecord[],
  items: Parameters<typeof candidateVerdict>[1] = [],
) {
  for (const ledger of [records, records.toReversed()]) {
    for (const work of [items, items.toReversed()]) {
      assert.strictEqual(candidateVerdict(ledger, work, 7, head), expected);
    }
  }
}

test('a single direct approval retains its signed reference and takes priority over task approvals', () => {
  const linked = review('work:a');
  for (const prRef of ['7', '#7']) {
    const approval = review(prRef, { decision: 'pass-notes', signature: 'signed' });
    expectChoice(approval, [approval, linked, review('work:b')], [task('a'), task('b')]);
    const stale = review('7', { headSha: earlier, decision: 'fail', patchId: 'empty' });
    expectChoice(approval, [stale, approval]);
  }
});

test('only the exact PR number or one leading hash identifies a direct review', () => {
  expectChoice(undefined, []);
  const unrelated = ['8', '#8', '07', '#07', '##7', '#7x', '7 ', 'work:7'].map((ref) => review(ref, { decision: 'fail' }));
  expectChoice(undefined, unrelated);
  const approval = review('7');
  expectChoice(approval, [...unrelated, approval]);
});

test('a task review requires the same PR, task id, stored reference and stored head', () => {
  const { id, pr, verdict } = task('a');
  const refusal = review('work:a', { decision: 'fail' });
  const approval = review('7');
  for (const item of [
    { id, verdict }, { id, pr: 8, verdict }, { id, pr }, { id: 'b', pr, verdict },
    { id, pr, verdict: task('b').verdict }, task('a', earlier), task('b'),
  ]) {
    expectChoice(undefined, [refusal], [item]);
    expectChoice(approval, [approval, refusal], [item]);
  }
  expectChoice(undefined, [review('work:a', { headSha: earlier })], [task('a')]);
  const linked = review('work:b');
  expectChoice(linked, [linked, refusal], [task('a', earlier), task('b')]);
});

test('duplicate direct approvals are ambiguous even with a single current task or a stale review', () => {
  const approval = review('7');
  const linked = review('work:a');
  for (const other of [review('7'), review('#7', { decision: 'pass-notes' })]) {
    expectChoice(undefined, [approval, other, linked, review('7', { headSha: earlier })], [task('a')]);
  }
});

test('multiple current task approvals are ambiguous and never fall back to a stale review', () => {
  const a = review('work:a');
  const b = review('work:b', { decision: 'pass-notes' });
  expectChoice(undefined, [a, b, review('7', { headSha: earlier })], [task('a'), task('b')]);
  expectChoice(undefined, [a, review('work:a')], [task('a')]);
});

test('a current ledger refusal overrides stored approval, direct approval and competing task approvals', () => {
  const refusal = review('work:a', { decision: 'fail' });
  const items = [task('a'), task('b'), task('c')];
  expectChoice(refusal, [review('7'), refusal], items);
  expectChoice(refusal, [review('7'), review('#7'), refusal], items);
  expectChoice(refusal, [review('work:b'), review('work:c'), refusal], items);
  expectChoice(refusal, [review('#7', { headSha: earlier, patchId: 'empty' }), refusal], items);
});

test('a direct refusal overrides a linked refusal and a direct approval under the other alias', () => {
  for (const prRef of ['7', '#7']) {
    const refusal = review(prRef, { decision: 'fail' });
    const approval = review(prRef === '7' ? '#7' : '7');
    expectChoice(refusal, [refusal, approval, review('work:a', { decision: 'fail' })], [task('a')]);
  }
});

test('only an empty earlier direct patch blocks a current task approval, regardless of timestamps', () => {
  const linked = review('work:a', { decision: 'pass-notes' });
  expectChoice(linked, [linked], [task('a')]);
  for (const time of ['2026-01-01T00:00:00.000Z', recordedAt, '2026-01-03T00:00:00.000Z', 'unknown']) {
    const stale = review('7', { headSha: earlier, recordedAt: time, decision: 'fail' });
    const empty = review('#7', { headSha: earlier, recordedAt: time, patchId: 'empty' });
    expectChoice(linked, [stale, linked], [task('a')]);
    expectChoice(empty, [empty, linked], [task('a')]);
    expectChoice(stale, [empty, stale, linked], [task('a')]);
  }
});

test('stale diagnostics prefer a numeric PR review, then its alias, then a single linked task', () => {
  const numeric = review('7', { headSha: earlier });
  const alias = review('#7', { headSha: earlier });
  const stale = review('work:a', { headSha: earlier, decision: 'fail' });
  const items = [task('a', earlier), task('b', earlier)];
  expectChoice(numeric, [numeric, alias, stale], items);
  expectChoice(alias, [alias, stale], items);
  expectChoice(stale, [stale], items);
  expectChoice(undefined, [stale, review('work:b', { headSha: earlier })], items);
  const current = review('work:c');
  expectChoice(current, [stale, current], [...items, task('c')]);
});

const binding = { branch: 'change' };

function landingTask(id: string, headSha = head) {
  return { ...task(id, headSha), binding };
}

function expectLanding(
  expected: VerdictRecord | undefined, records: readonly VerdictRecord[],
  items: Parameters<typeof landingVerdict>[1] = [],
) {
  const target = { prNumber: 7, headBranch: 'change', headSha: head, patchId: 'patch' };
  for (const ledger of [records, records.toReversed()]) {
    for (const work of [items, items.toReversed()]) {
      assert.strictEqual(landingVerdict(ledger, work, target), expected);
    }
  }
}

test('landing ignores withdrawn aliases and blocks contradictions in every ledger order', () => {
  for (const [first, second] of [['7', '#7'], ['#7', '7']] as const) {
    const live = review(second);
    const refusal = review(second, { decision: 'fail' });
    expectLanding(live, [review(first, { retired: true }), live]);
    expectLanding(refusal, [review(first), refusal]);
    expectLanding(refusal, [review(first), refusal, review('work:a')], [landingTask('a')]);
    expectLanding(undefined, [review(first), live]);
  }
});

test('landing considers every task linked by PR or by branch and ignores conflicting links', () => {
  const { id, pr, verdict } = task('a');
  const withdrawn = review('7', { retired: true });
  const linked = review('work:a');
  for (const item of [{ id, pr, verdict, binding: { branch: 'other' } }, { id, verdict, binding }]) {
    expectLanding(linked, [withdrawn, linked], [landingTask('b'), item]);
  }
  for (const item of [
    { id, pr: 8, verdict, binding }, { id, verdict, binding: { branch: 'other' } }, { id, pr, binding },
    { id: 'b', pr, verdict, binding }, landingTask('a', earlier),
  ]) {
    expectLanding(undefined, [withdrawn, linked], [item]);
  }
  const items = [landingTask('a'), landingTask('b')];
  const direct = review('7');
  const refusal = review('work:b', { decision: 'fail' });
  expectLanding(direct, [direct, linked, review('work:b')], items);
  expectLanding(refusal, [direct, linked, refusal], items);
  expectLanding(undefined, [linked, review('work:b')], items);
});

test('landing carries one same-patch review only when the ledger has no direct or linked record', () => {
  const carried = review('8', { headSha: earlier });
  expectLanding(carried, [carried], [landingTask('a')]);
  expectLanding(carried, [carried, review('9', { retired: true }), review('10', { patchId: 'other' })]);
  const refusal = review('9', { decision: 'fail' });
  expectLanding(refusal, [refusal]);
  expectLanding(undefined, [carried, refusal]);
  expectLanding(undefined, [carried, review('9')]);
  expectLanding(undefined, [review('8', { retired: true })]);

  expectLanding(undefined, [carried, review('7'), review('#7')]);
  for (const prRef of ['7', '#7']) expectLanding(undefined, [carried, review(prRef, { retired: true })]);
  const unreviewed = { id: 'a', pr: 7, binding };
  for (const item of [unreviewed, landingTask('a')]) {
    expectLanding(undefined, [carried, review('work:a', { retired: true })], [item]);
  }
  expectLanding(undefined, [carried, review('work:a')], [unreviewed]);
});

test('landing keeps an earlier linked review after its task records the rebased head', () => {
  const item = { ...landingTask('a'), verdict: { ...task('a').verdict, patchId: 'patch' } };
  const stale = review('work:a', { headSha: earlier });
  expectLanding(stale, [stale, review('8')], [item]);
  for (const fields of [{ patchId: 'other' }, { recordedAt: 'other' }, { retired: true as const }]) {
    expectLanding(undefined, [{ ...stale, ...fields }, review('8')], [item]);
  }
});

test('landing never carries an earlier approval past a refusal of the same patch', () => {
  const approval = review('7', { headSha: earlier });
  const refusal = review('#7', { headSha: earlier, decision: 'fail' });
  expectLanding(refusal, [approval, refusal]);
  expectLanding(approval, [approval, { ...refusal, patchId: 'other' }]);
  const current = review('7');
  expectLanding(current, [current, refusal]);
});

const moved = 'c'.repeat(40);

function carriedTask(id: string) {
  return { ...landingTask(id), verdict: { ...task(id, moved).verdict, patchId: 'patch' } };
}

test('landing follows the stored review after a second move or a return to its original head', () => {
  const item = carriedTask('a');
  const byBranch = { id: 'a', binding, verdict: item.verdict };
  for (const headSha of [earlier, head]) {
    const original = review('work:a', { headSha, signature: 'signed' });
    for (const work of [item, byBranch]) {
      expectLanding(original, [original, review('7', { retired: true }), review('8')], [work]);
    }
  }
});

test('landing never replaces the stored review with another record of the task', () => {
  const item = carriedTask('a');
  for (const headSha of [earlier, head, moved]) {
    const original = review('work:a', { headSha });
    const withdrawn = review('work:a', { headSha, retired: true });
    const unrelated = review('work:a', { headSha, recordedAt: 'other' });
    for (const record of [withdrawn, unrelated, review('work:a', { headSha, patchId: 'other' })]) {
      expectLanding(undefined, [record, review('8')], [item]);
    }
    expectLanding(undefined, [withdrawn, unrelated], [item]);
    expectLanding(undefined, [original, unrelated], [item]);
    expectLanding(undefined, [original], [{ ...item, id: 'b' }]);
    expectLanding(undefined, [original, review('work:b', { headSha })], [item, carriedTask('b')]);
  }
});

test('landing never carries the stored review past a refusal of its task', () => {
  const item = carriedTask('a');
  const original = review('work:a', { headSha: earlier });
  const returned = review('work:a');
  const refusal = review('work:a', { decision: 'fail', recordedAt: 'later' });
  const samePatch = { ...refusal, headSha: 'd'.repeat(40) };
  const otherPatch = { ...refusal, patchId: 'other' };
  for (const refused of [refusal, samePatch, otherPatch, review('#7', { headSha: earlier, decision: 'fail' })]) {
    expectLanding(refused, [original, refused], [item]);
  }
  expectLanding(refusal, [returned, refusal], [item]);
  expectLanding(original, [original, { ...samePatch, patchId: 'other' }], [item]);
});

test('current linked decisions survive earlier history and unrelated current PR refusals', () => {
  const history = review('work:a', { headSha: earlier });
  const unrelatedRefusal = review('8', { decision: 'fail' });
  for (const decision of ['pass', 'fail'] as const) {
    const current = review('work:a', { decision });
    expectChoice(current, [history, current, unrelatedRefusal], [task('a')]);
  }
});
