import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyNotice, type DeliveredNotice, type NoticeChange, type NoticeState } from './notice-state.js';

const SHA = '2b240d5683fdb06e5a3198f8aeb6c77878389e58';
const NEXT_SHA = '7c1e9b43' + '0'.repeat(32);
const PR = 'example/repo#405';

const state = (attempt: number, decision: string, extra: Partial<NoticeState> = {}): NoticeState =>
  Object.freeze({ target: PR, sha: SHA, attempt, decision, ...extra });
const sent = (attempt: number, decision: string, extra: Partial<DeliveredNotice> = {}): DeliveredNotice =>
  Object.freeze({ target: PR, sha: SHA, attempt, decision, receipt: 'acknowledged', ...extra });

const rows: readonly (readonly [string, NoticeState, readonly DeliveredNotice[], NoticeChange])[] = [
  ['N1 nothing delivered yet', state(1, 'pending'), [], 'new'],
  ['N2 only another target was delivered', state(1, 'pending'), [sent(1, 'pending', { target: 'example/repo#406' })], 'new'],
  ['N3 the same target, SHA, attempt and decision', state(1, 'failed'), [sent(1, 'failed')], 'same'],
  ['N4 the same state whose receipt is unconfirmed is still the same', state(1, 'failed'), [sent(1, 'failed', { receipt: 'unconfirmed' })],
    'same'],
  ['N5 a new decision in the same attempt', state(1, 'failed'), [sent(1, 'pending')], 'changed'],
  ['N6 a new attempt with the same decision', state(2, 'pending'), [sent(1, 'pending')], 'changed'],
  ['N7 an older attempt of the same SHA arriving late', state(1, 'failed'), [sent(2, 'passed')], 'stale'],
  ['N8 a lower attempt on a new SHA is a change, not stale', state(1, 'pending', { sha: NEXT_SHA }), [sent(2, 'passed')], 'changed'],
  ['N9 a SHA that differs only in case is a change', state(1, 'failed', { sha: SHA.toUpperCase() }), [sent(1, 'failed')], 'changed'],
  ['N10 a target that differs only in case is new', state(1, 'failed', { target: 'Example/Repo#405' }), [sent(1, 'failed')], 'new'],
  ['N11 the last delivery for the target decides: equal to it', state(2, 'passed'), [sent(1, 'failed'), sent(2, 'passed')], 'same'],
  ['N12 the last delivery for the target decides: older than it', state(1, 'failed'), [sent(1, 'failed'), sent(2, 'passed')], 'stale'],
  ['N13 an equal earlier delivery does not make it the same', state(1, 'pending'), [sent(1, 'pending'), sent(1, 'passed')], 'changed'],
  ['N14 a decision with a trailing space is a change', state(1, 'failed '), [sent(1, 'failed')], 'changed'],
  ['N15 later deliveries for other targets do not hide this one', state(1, 'failed'),
    [sent(1, 'failed'), sent(3, 'passed', { target: 'example/repo#406' })], 'same'],
];

for (const [name, observed, delivered, expected] of rows) {
  test(name, () => assert.equal(classifyNotice(observed, Object.freeze([...delivered])), expected));
}
