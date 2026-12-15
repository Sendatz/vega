import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkNext } from '../types.js';
import { holdMergeAction } from './next-hold.js';

const merge: WorkNext = Object.freeze({
  id: 'task-1',
  title: 'Correct constant',
  stage: 'review-passed',
  stageLabel: 'Independent review passed',
  actor: 'lander',
  action: 'merge task-1',
  command: 'svega task merge task-1',
});

const held = (reason: string): WorkNext => ({
  id: 'task-1',
  title: 'Correct constant',
  stage: 'review-passed',
  stageLabel: 'Independent review passed',
  actor: 'none',
  action: `hold merge: trunk impact could not be computed (${reason})`,
});

test('A1 a merge suggestion becomes a hold with the error message and no command', () => {
  const result = holdMergeAction(merge, new Error('Could not resolve trunk. Specify an explicit ref.'));
  assert.deepStrictEqual(result, held('Could not resolve trunk. Specify an explicit ref.'));
  assert.equal('command' in result, false);
  assert.equal('kickoff' in result, false);
});

const reasons: readonly (readonly [string, unknown, string])[] = [
  ['A2 only the first line of a multi-line message is kept', new Error('git merge-base failed\nfatal: bad revision\n'), 'git merge-base failed'],
  ['A3 the message is not trimmed', new Error('  spaced out  '), '  spaced out  '],
  ['A4 an empty message becomes "unknown error"', new Error(''), 'unknown error'],
  ['A5 a message that starts with a newline becomes "unknown error"', new Error('\nsecond line'), 'unknown error'],
  ['A6 a thrown string is used as the message', 'plain text', 'plain text'],
  ['A7 a thrown undefined is shown as text', undefined, 'undefined'],
  ['A8 a thrown number is shown as text', 42, '42'],
  ['A9 a thrown plain object is shown as text', {}, '[object Object]'],
  ['A10 a carriage return before the newline is kept', new Error('first\r\nsecond'), 'first\r'],
  ['A11 an Error subclass uses its message', new TypeError('bad ref'), 'bad ref'],
  ['A12 an object with a message field that is not an Error is shown as text', { message: 'not used' }, '[object Object]'],
];

for (const [name, error, reason] of reasons) {
  test(name, () => assert.deepStrictEqual(holdMergeAction(merge, error), held(reason)));
}

test('A13 a suggestion without a stage label gets no stageLabel key', () => {
  const { stageLabel: _label, ...unlabelled } = merge;
  const result = holdMergeAction(unlabelled, new Error('x'));
  assert.equal('stageLabel' in result, false);
  assert.equal(result.action, 'hold merge: trunk impact could not be computed (x)');
});

test('A14 a kickoff on the merge suggestion is dropped', () => {
  const result = holdMergeAction({ ...merge, kickoff: 'Read worker.md' }, new Error('x'));
  assert.equal('kickoff' in result, false);
});

for (const actor of ['owner', 'verifier', 'none'] as const) {
  test(`A15 a suggestion for actor ${actor} is returned as the same object`, () => {
    const other: WorkNext = Object.freeze({ ...merge, actor });
    assert.equal(holdMergeAction(other, new Error('x')), other);
  });
}

test('A16 the input is not changed and the result is a new object', () => {
  const result = holdMergeAction(merge, new Error('x'));
  assert.notEqual(result, merge);
  assert.equal(merge.actor, 'lander');
  assert.equal(merge.command, 'svega task merge task-1');
});
