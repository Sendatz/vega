import assert from 'node:assert/strict';
import test from 'node:test';
import { splitReportLines } from './report-lines.js';

const EXISTING_DELIMITER = /\r(?:\x1b\[[0-9;]*m)*\n|\r|\n/;

const OUTPUTS = {
  empty: '',
  'a single line': 'one',
  'a trailing separator': 'one\n',
  'a trailing CRLF': 'one\r\n',
  'only separators': '\n\r\r\n\n',
  'consecutive separators': 'one\n\n\r\r\ntwo\r\n\r\nthree',
  'mixed separators': 'a\nb\rc\r\nd\r\x1b[39me\r\x1b[39m\x1b[0;1m\x1b[m\nf\n\rg',
  'CR with codes and no LF': 'a\r\x1b[39m\x1b[90mb\r\x1b[39m',
  'ANSI within text': '\x1b[32m✔ name\x1b[39m\n\x1b[90m(1ms)\x1b[39m',
  'non-BMP text': '😀 first\r\n𝒳 second 🎉\r\x1b[39m\n👩‍👩‍👧',
};

for (const [name, output] of Object.entries(OUTPUTS)) {
  test(`report lines keep the existing split and the original text for ${name}`, () => {
    const { lines, rawSpan } = splitReportLines(output);
    assert.deepEqual(lines, output.split(EXISTING_DELIMITER));
    assert.equal(rawSpan(0, lines.length - 1), output);
    lines.forEach((line, index) => assert.equal(rawSpan(index, index), line));
  });
}

test('a raw span keeps interior delimiters and drops the outer ones', () => {
  const { lines, rawSpan } = splitReportLines('first 😀\r\nsecond\r\x1b[39m\nthird\rfourth\n\nsixth\n');
  assert.deepEqual(lines, ['first 😀', 'second', 'third', 'fourth', '', 'sixth', '']);
  assert.equal(rawSpan(0, 0), 'first 😀');
  assert.equal(rawSpan(0, 1), 'first 😀\r\nsecond');
  assert.equal(rawSpan(1, 3), 'second\r\x1b[39m\nthird\rfourth');
  assert.equal(rawSpan(3, 5), 'fourth\n\nsixth');
  assert.equal(rawSpan(4, 4), '');
  assert.equal(rawSpan(5, 5), 'sixth');
  assert.equal(rawSpan(5, 6), 'sixth\n');
  assert.equal(rawSpan(6, 6), '');
});

test('a raw span rejects invalid and reversed line indexes', () => {
  const { rawSpan } = splitReportLines('one\ntwo\nthree');
  const invalid: [number, number][] = [
    [-1, 0], [0, -1], [0, 3], [3, 3], [2, 1], [1, 0],
    [0.5, 1], [0, 1.5], [Number.NaN, 1], [0, Number.NaN], [0, Number.POSITIVE_INFINITY],
  ];
  for (const [start, endInclusive] of invalid) {
    assert.throws(() => rawSpan(start, endInclusive), RangeError, `${start}..${endInclusive}`);
  }
  assert.throws(() => splitReportLines('').rawSpan(0, 1), RangeError);
});
