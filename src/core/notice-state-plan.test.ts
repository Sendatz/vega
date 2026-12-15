import assert from 'node:assert/strict';
import test from 'node:test';
import { planNotices, type DeliveredNotice, type NoticeState } from './notice-state.js';

const SHA = '2b240d5683fdb06e5a3198f8aeb6c77878389e58';
const PR = 'example/repo#405';
const OTHER = 'example/repo#410';

const state = (attempt: number, decision: string, target = PR): NoticeState => Object.freeze({ target, sha: SHA, attempt, decision });
const record = (notice: NoticeState, receipt: DeliveredNotice['receipt'] = 'unconfirmed'): DeliveredNotice => ({ ...notice, receipt });

test('T1 the same notice 100 times is planned once and recorded once as unconfirmed', () => {
  const failed = state(1, 'failed');
  const plan = planNotices(Object.freeze(Array.from({ length: 100 }, () => failed)), []);
  assert.equal(plan.notify.length, 1);
  assert.equal(plan.notify[0], failed);
  assert.deepStrictEqual(plan.delivered, [record(failed)]);
});

test('T2 after a restart the same 100 notices are planned zero times and the record is unchanged', () => {
  const failed = state(1, 'failed');
  const delivered = Object.freeze([Object.freeze(record(failed))]);
  const plan = planNotices(Object.freeze(Array.from({ length: 100 }, () => failed)), delivered);
  assert.deepStrictEqual(plan.notify, []);
  assert.equal(plan.delivered.length, 1);
  assert.equal(plan.delivered[0], delivered[0]);
});

test('T3 results arriving in reverse order: the older attempt is not planned', () => {
  const plan = planNotices([state(2, 'passed'), state(1, 'failed')], []);
  assert.deepStrictEqual(plan.notify, [state(2, 'passed')]);
  assert.deepStrictEqual(plan.delivered, [record(state(2, 'passed'))]);
});

test('T4 a failure, a retry and its success are three meaningful changes', () => {
  const plan = planNotices([state(1, 'failed'), state(2, 'pending'), state(2, 'passed')], []);
  assert.deepStrictEqual(plan.notify, [state(1, 'failed'), state(2, 'pending'), state(2, 'passed')]);
});

test('T5 an unconfirmed delivery stays in the record when a newer state is planned', () => {
  const older = Object.freeze(record(state(1, 'failed')));
  const plan = planNotices([state(2, 'pending')], Object.freeze([older]));
  assert.equal(plan.delivered.length, 2);
  assert.equal(plan.delivered[0], older);
  assert.equal(plan.delivered[0]?.receipt, 'unconfirmed');
  assert.deepStrictEqual(plan.delivered[1], record(state(2, 'pending')));
});

test('T6 an acknowledged delivery is kept as it is', () => {
  const acked = Object.freeze(record(state(1, 'failed'), 'acknowledged'));
  const plan = planNotices([state(1, 'failed'), state(2, 'passed')], Object.freeze([acked]));
  assert.deepStrictEqual(plan.notify, [state(2, 'passed')]);
  assert.equal(plan.delivered[0], acked);
  assert.equal(plan.delivered[0]?.receipt, 'acknowledged');
});

test('T7 interleaved targets are planned once each, in arrival order, not sorted', () => {
  const plan = planNotices([state(2, 'pending', OTHER), state(1, 'pending'), state(2, 'pending', OTHER), state(1, 'pending')], []);
  assert.deepStrictEqual(plan.notify, [state(2, 'pending', OTHER), state(1, 'pending')]);
});

test('T8 duplicates followed by a real change give two notices', () => {
  const pending = state(1, 'pending');
  const plan = planNotices([pending, pending, pending, state(1, 'passed')], []);
  assert.deepStrictEqual(plan.notify, [pending, state(1, 'passed')]);
});

test('T9 nothing observed plans nothing and keeps the record', () => {
  const delivered = Object.freeze([Object.freeze(record(state(1, 'failed')))]);
  const plan = planNotices([], delivered);
  assert.deepStrictEqual(plan.notify, []);
  assert.deepStrictEqual(plan.delivered, delivered);
  assert.equal(plan.delivered[0], delivered[0]);
});

test('T10 the inputs are not changed', () => {
  const observed = Object.freeze([state(1, 'failed')]);
  const delivered = Object.freeze([Object.freeze(record(state(1, 'pending', OTHER)))]);
  planNotices(observed, delivered);
  assert.equal(observed.length, 1);
  assert.equal(delivered.length, 1);
});

test('T11 the card replay: 100 copies, restart, reverse order, success after retry', () => {
  const failed = state(1, 'failed');
  const round1 = planNotices(Array.from({ length: 100 }, () => failed), []);
  const round2 = planNotices(Array.from({ length: 100 }, () => failed), round1.delivered);
  const round3 = planNotices([state(2, 'pending'), state(1, 'failed')], round2.delivered);
  const round4 = planNotices([state(2, 'passed'), state(2, 'passed')], round3.delivered);
  assert.deepStrictEqual([round1, round2, round3, round4].map((round) => round.notify.length), [1, 0, 1, 1]);
  assert.deepStrictEqual(round4.delivered.map(({ attempt, decision, receipt }) => [attempt, decision, receipt]), [
    [1, 'failed', 'unconfirmed'], [2, 'pending', 'unconfirmed'], [2, 'passed', 'unconfirmed'],
  ]);
});

test('T12 a replay after a different decision and a restart cannot re-emit a delivered key', () => {
  const first = planNotices([state(1, 'pending'), state(1, 'passed')], []);
  const replay = planNotices([state(1, 'pending'), state(1, 'passed')], structuredClone(first.delivered));
  assert.deepEqual(replay.notify, []);
  assert.deepEqual(replay.delivered, first.delivered);
});

test('T13 a late progress observation cannot undo a terminal result of that attempt', () => {
  const done = [record(state(3, 'failed'))];
  const replay = planNotices([state(3, 'pending'), state(3, 'running'), state(4, 'pending')], done);
  assert.deepEqual(replay.notify, [state(4, 'pending')]);
  assert.equal(replay.delivered[0], done[0]);
});

test('T14 older attempt of a previous head cannot become current on interleaved targets', () => {
  const next = { ...state(1, 'pending'), sha: SHA.toUpperCase() };
  const delivered = [record(state(5, 'passed')), record(next)];
  const input = [state(2, 'changed'), state(1, 'pending', OTHER), { ...next, decision: 'passed' }];
  const copy = structuredClone({ input, delivered });
  const plan = planNotices(input, delivered);
  assert.deepEqual(plan.notify, input.slice(1));
  assert.deepEqual({ input, delivered }, copy);
});

test('T15 a repeated key interleaved with another decision remains deduplicated', () => {
  const batch = [state(1, 'choose'), state(1, 'update'), state(1, 'choose')];
  assert.deepEqual(planNotices(batch, []).notify, batch.slice(0, 2));
});
