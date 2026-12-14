import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SPEC_POINT_LINE,
  printedSpecName,
  specCloserIndexes,
  summarizedPoints,
  surplusPointLines,
} from './spec-shape.js';

function closers(lines: readonly string[]): readonly number[] {
  return [...specCloserIndexes(Object.freeze([...lines]))];
}

function summary(tests: number, suites?: number): readonly string[] {
  return [
    `ℹ tests ${tests}`,
    ...(suites === undefined ? [] : [`ℹ suites ${suites}`]),
    `ℹ pass ${tests}`,
    'ℹ fail 0',
    'ℹ cancelled 0',
    'ℹ skipped 0',
    'ℹ todo 0',
  ];
}

test('point lines are the four reporter symbols followed by a space', () => {
  for (const line of ['▶ a', '  ✔ a', '✖ a', '﹣ a']) assert.match(line, SPEC_POINT_LINE);
  for (const line of ['ℹ tests 1', '✔a', 'x ✔ a', '']) assert.doesNotMatch(line, SPEC_POINT_LINE);
});

test('closes nested suites at their own indentation after children', () => {
  assert.deepEqual(closers([
    '▶ outer',
    '  ▶ inner',
    '    ✔ a (0.5ms)',
    '  ✔ inner (1.25ms)',
    '  ✖ b (0.1ms)',
    '✖ outer (12.345ms)',
  ]), [3, 5]);
});

test('keeps legitimate duplicate test names as tests', () => {
  assert.deepEqual(closers(['✔ same (1ms)', '✔ same (1ms)']), []);
  assert.deepEqual(closers(['▶ s', '  ✔ same (1ms)', '  ✔ same (1ms)', '✔ s (2ms)']), [3]);
});

test('does not close a suite without a child', () => {
  assert.deepEqual(closers(['▶ s', '✔ s (1ms)']), []);
});

test('does not close a suite on a different name or indentation', () => {
  assert.deepEqual(closers(['▶ s', '  ✔ a (1ms)', '✔ other (1ms)']), []);
  assert.deepEqual(closers(['▶ s', '  ✔ a (1ms)', '✔ s extra (1ms)']), []);
  assert.deepEqual(closers(['▶ s', '    ✔ a (1ms)', '  ✔ s (1ms)']), []);
  assert.deepEqual(closers(['  ▶ s', '    ✔ a (1ms)', '✔ s (1ms)']), []);
});

test('closes a suite line that carries a directive suffix', () => {
  assert.deepEqual(closers(['▶ s', '  ✔ a (1ms)', '﹣ s (1ms) # SKIP']), [2]);
});

test('a child named like its suite is not the closing line', () => {
  assert.deepEqual(closers(['▶ s', '  ✔ s (1ms)', '✔ s (2ms)']), [2]);
});

test('requires a well formed decimal timing on the closing line', () => {
  for (const timing of ['(1.ms)', '(.5ms)', '(1s)', '']) {
    assert.deepEqual(closers(['▶ s', '  ✔ a (1ms)', `✔ s ${timing}`]), []);
  }
});

test('strips the reporter colors and timing while keeping the label as printed', () => {
  assert.equal(printedSpecName('\x1b[32m✔  a  b  \x1b[90m(1.5ms)\x1b[39m\x1b[39m'), ' a  b ');
  assert.equal(printedSpecName('✔ plain (2ms)'), 'plain');
  assert.equal(
    printedSpecName('\x1b[32m✔ \x1b[31mred\x1b[39m.test.js \x1b[90m(3ms)\x1b[39m'),
    '\x1b[31mred\x1b[39m.test.js',
  );
});

test('counts the points of a complete summary with and without suites', () => {
  assert.equal(summarizedPoints(Object.freeze(summary(3)), 0), 3);
  assert.equal(summarizedPoints(Object.freeze(summary(3, 2)), 0), 5);
});

test('counts nothing for an incomplete or misplaced summary', () => {
  assert.equal(summarizedPoints(summary(3).slice(0, -1), 0), undefined);
  assert.equal(summarizedPoints(summary(3, 1).slice(0, -1), 0), undefined);
  assert.equal(summarizedPoints(summary(3).filter((line) => !line.startsWith('ℹ fail')), 0), undefined);
  assert.equal(summarizedPoints(summary(3), 1), undefined);
  assert.equal(summarizedPoints(['ℹ tests many', ...summary(1).slice(1)], 0), undefined);
});

test('keeps a running surplus of point lines over summaries', () => {
  const lines = Object.freeze([
    '▶ s',
    '  ✔ a (1ms)',
    '✔ s (2ms)',
    '✔ printed by the test (1ms)',
    ...summary(1, 1),
    '✔ printed after (1ms)',
  ]);
  const closing = new Set([2]);

  assert.deepEqual(surplusPointLines(lines, closing), [1, 2, 2, 3, 1, 1, 1, 1, 1, 1, 1, 2]);
  assert.deepEqual([...closing], [2]);
});

test('goes negative when a summary precedes its point lines', () => {
  const lines = Object.freeze([...summary(1), '✔ a (1ms)']);

  assert.deepEqual(surplusPointLines(lines, new Set()), [-1, -1, -1, -1, -1, -1, 0]);
});
