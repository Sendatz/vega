import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spanContext } from './spec-span-candidates.js';
import { relevantSpans, type SpecPointKind } from './spec-span-relevance.js';
import { specRuns } from './spec-summary-blocks.js';

const totals = (tests: number) => [`ℹ tests ${tests}`, 'ℹ suites 0', `ℹ pass ${tests}`, 'ℹ fail 0', 'ℹ cancelled 0',
  'ℹ skipped 0', 'ℹ todo 0'];
const duration = 'ℹ duration_ms 3';
// Every timed top-level check mark is a test unless listed as a load.
const relevant = (lines: readonly string[], loads: readonly number[] = []) => {
  const kinds: (SpecPointKind | undefined)[] = lines.map((line, index) =>
    (loads.includes(index) ? 'load' : /^\s*✔ .* \(\d+(?:\.\d+)?ms\)$/.test(line) ? 'test' : undefined));
  return relevantSpans(spanContext(lines, specRuns(lines)), kinds, lines.map(() => 0));
};
const run = (names: readonly string[], tail: readonly string[] = []) =>
  [...names.map((name) => `✔ ${name} (1ms)`), ...tail, ...totals(names.length), duration];

test('S3-1 a duration-framed empty file is one relevant span', () => {
  assert.deepEqual(relevant(['✔ x (1ms)', ...totals(1), duration, '✔ last (20ms)', ...totals(1), duration]), [[0, 9]]);
});

test('S3-2 the same three tests run twice leave one relevant span', () => {
  assert.deepEqual(relevant([...run(['a', 'b', 'c']), ...run(['a', 'b', 'c'])]), [[2, 11]]);
});

test('S3-3 a run ending in printed text after its points has no relevant span', () => {
  assert.deepEqual(relevant([...run(['a', 'b', 'c'], ['bye']), ...run(['a', 'b', 'c'], ['bye'])]), []);
});

test('S3-4 a span must merge every run with proof', () => {
  assert.deepEqual(relevant([...run(['a']), ...run(['b']), ...run(['c'])]), [[0, 18]]);
});

test('S3-5 a report that counts one ends exactly at the span end', () => {
  const lines = ['✔ x (1ms)', ...totals(1), duration, '✔ last (2ms)', 'q (3ms)', ...totals(1), duration];
  assert.deepEqual(relevant(lines), [[0, 10]]);
});

test('S3-6 a stream that does not end like one Node run is not judged', () => {
  assert.deepEqual(relevant(['✔ x (1ms)', ...totals(1), '✔ last (2ms)', ...totals(1)]), []);
});

test('S3-7 reports that disagree are not judged', () => {
  assert.deepEqual(relevant([...run(['a']), ...run(['b', 'c'])]), []);
});

test('S3-8 known loads count toward the margin', () => {
  const lines = [...run(['a', 'b']), ...run(['c', 'd'])];
  assert.deepEqual(relevant(lines), [[1, 10]]);
  assert.deepEqual(relevant(lines, [11]), [[1, 10], [0, 10]]);
});

const counted = (tests: number, pass: number) => [`ℹ tests ${tests}`, 'ℹ suites 0', `ℹ pass ${pass}`, 'ℹ fail 0',
  'ℹ cancelled 0', 'ℹ skipped ' + String(tests - pass), 'ℹ todo 0'];
const block = (names: readonly string[], tests: number, pass: number, tail: readonly string[] = []) =>
  [...names.map((name) => `✔ ${name} (1ms)`), ...tail, ...counted(tests, pass), duration];

test('S3-9 the proof margin as a whole: a run needs pass above loads and surplus', () => {
  const lines = [...block(['a'], 1, 0), ...block(['b'], 1, 0), ...block(['c'], 1, 0)];
  assert.deepEqual(relevant(lines, [18]), [[0, 9], [9, 18], [0, 18]]);
});

test('S3-10 the loads term of the proof margin', () => {
  const lines = [...block(['a'], 2, 1, ['bye']), ...block(['b', 'c'], 2, 1), ...block([], 2, 1)];
  assert.deepEqual(relevant(lines, [11]), [[0, 10]]);
});

test('S3-11 the surplus term of the proof margin', () => {
  const lines = [...block(['a', 'b', 'c'], 1, 1), ...block(['d'], 1, 1), ...block([], 1, 1)];
  assert.deepEqual(relevant(lines), []);
});

test('S3-12 the anchor when the first run with proof is the last run', () => {
  const lines = [...block(['a', 'b'], 1, 1), ...block(['c'], 1, 1)];
  assert.deepEqual(relevant(lines), [[1, 10], [0, 10]]);
});

test('S3-13 the final sort is by length, then by start', () => {
  const lines = [...block(['a', 'b'], 2, 1), ...block(['c', 'd'], 2, 1)];
  assert.deepEqual(relevant(lines), [[1, 10], [0, 10], [1, 11]]);
});

test('S3-14 the loads term of the fourth relevance condition', () => {
  const lines = [...block(['a', 'b'], 3, 2), ...block(['c', 'd'], 3, 2)];
  assert.deepEqual(relevant(lines, [11]), [[1, 10]]);
});

test('S3-15 the agree guard on its own', () => {
  const lines = [...block(['a'], 2, 2), ...block(['b'], 1, 1)];
  assert.deepEqual(relevant(lines), []);
});
