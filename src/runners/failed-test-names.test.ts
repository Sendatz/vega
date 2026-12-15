import assert from 'node:assert/strict';
import test from 'node:test';
import { failedTestNames } from './failed-test-names.js';

// The shape `node --test --test-reporter=tap` prints (also Node 22's default when stdout is not a terminal).
const NODE_TAP = [
  'TAP version 13',
  '# Subtest: adds the tax',
  'not ok 1 - adds the tax',
  '  ---',
  '  duration_ms: 0.7',
  "  failureType: 'testCodeFailure'",
  '  ...',
  '# Subtest: keeps the total',
  'ok 2 - keeps the total',
  '# Subtest: group',
  '    # Subtest: inner fails',
  '    not ok 1 - inner fails',
  '      ---',
  '      ...',
  '    # Subtest: inner ok',
  '    ok 2 - inner ok',
  '    1..2',
  'not ok 3 - group',
  '# Subtest: rounds \\# the fee',
  'not ok 4 - rounds \\# the fee',
  '1..4',
  '# tests 6',
  '# pass 2',
  '# fail 4',
  '',
].join('\n');

const lines = (...rows: string[]): string => rows.join('\n');
const failures = (count: number): string =>
  Array.from({ length: count }, (_, index) => `not ok ${index + 1} - case ${index + 1}`).join('\n');

const rows: readonly (readonly [string, string, readonly string[]])[] = [
  ['F1 Node TAP: failed tests in output order, nested ones included, escapes kept', NODE_TAP,
    ['adds the tax', 'inner fails', 'group', 'rounds \\# the fee']],
  ['F2 a passing run has no failed tests', lines('TAP version 13', 'ok 1 - adds', '1..1', '# fail 0'), []],
  ['F3 empty output', '', []],
  ['F4 CRLF line ends are not part of the name', 'not ok 1 - adds\r\nnot ok 2 - rounds\r\n', ['adds', 'rounds']],
  ['F5 TODO and SKIP directives are not failures, in any case', lines(
    'not ok 1 - flaky # TODO later', 'not ok 2 - lower # todo', 'not ok 3 - gone # SKIP', 'not ok 4 - real'), ['real']],
  ['F6 an escaped hash is not a directive', 'not ok 1 - hash \\# TODO kept', ['hash \\# TODO kept']],
  ['F7 at most 20 names, the first 20 in order', failures(25),
    Array.from({ length: 20 }, (_, index) => `case ${index + 1}`)],
  ['F8 exactly 20 names are all kept', failures(20), Array.from({ length: 20 }, (_, index) => `case ${index + 1}`)],
  ['F9 spaces inside, before and after the name are kept', 'not ok 1 -  lead and trail  ', [' lead and trail  ']],
  ['F10 repeated names are all kept', lines('not ok 1 - same', 'not ok 2 - same'), ['same', 'same']],
  ['F11 the name keeps its case', 'not ok 1 - Adds The Tax', ['Adds The Tax']],
  ['F12 lines that are not TAP failures are ignored', lines(
    '✖ adds the tax (0.7ms)', 'ok 1 - passes', '# not ok 1 - comment', 'not ok - no number', 'not ok 1 adds',
    'NOT OK 1 - shouting', '\tnot ok 1 - tab indent', 'xnot ok 1 - prefix'), []],
];

for (const [name, tap, expected] of rows) {
  test(name, () => assert.deepEqual(failedTestNames(tap), expected));
}

test('F13 a long name is cut to its first 200 code points', () => {
  const long = 'a'.repeat(250);
  assert.deepEqual(failedTestNames(`not ok 1 - ${long}`), ['a'.repeat(200)]);
  assert.deepEqual(failedTestNames(`not ok 1 - ${'b'.repeat(200)}`), ['b'.repeat(200)]);
});

test('F14 cutting never splits a character outside the basic plane', () => {
  const [name = ''] = failedTestNames(`not ok 1 - ${'😀'.repeat(201)}`);
  assert.equal(name, '😀'.repeat(200));
  assert.equal(name.length, 400);
});
