import assert from 'node:assert/strict';
import test from 'node:test';
import type { VerdictRecord, WorkVerdictRef } from '../types.js';
import { candidateVerdict } from './candidate-verdict.js';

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

test('current linked decisions survive earlier history and unrelated current PR refusals', () => {
  const history = review('work:a', { headSha: earlier });
  const unrelatedRefusal = review('8', { decision: 'fail' });
  for (const decision of ['pass', 'fail'] as const) {
    const current = review('work:a', { decision });
    expectChoice(current, [history, current, unrelatedRefusal], [task('a')]);
  }
});
