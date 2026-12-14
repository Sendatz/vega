import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crossingSpans, isFeasibleSpan, spanContext, spanName } from './spec-span-candidates.js';
import { specRuns } from './spec-summary-blocks.js';

const totals = (tests: number, fail = 0) => [`ℹ tests ${tests}`, 'ℹ suites 0', `ℹ pass ${tests - fail}`, `ℹ fail ${fail}`,
  'ℹ cancelled 0', 'ℹ skipped 0', 'ℹ todo 0'];
const duration = 'ℹ duration_ms 3';
const spans = (lines: readonly string[], position = 0, covered: readonly boolean[] = []) =>
  crossingSpans(spanContext(lines, specRuns(lines), covered), position);
const spoof = ['✔ x', ...totals(1), '✔ last (20ms)', ...totals(1), duration];

test('S2-1 the empty-file name across one summary is the only span', () => {
  assert.deepEqual(spans(spoof), [[0, 8]]);
});

test('S2-2 genuine output twice lists only count-feasible spans, shortest first', () => {
  const run = ['✔ a (1ms)', '✔ b (1ms)', ...totals(2), duration];
  assert.deepEqual(spans([...run, ...run]), [[1, 10], [0, 10], [1, 11]]);
});

test('S2-3 a span never crosses a summary with failures', () => {
  assert.deepEqual(spans(['✔ x', ...totals(1, 1), '✔ last (20ms)', ...totals(1), duration]), []);
});

test('S2-4 a span never covers a line already folded', () => {
  assert.deepEqual(spans(spoof, 0, spoof.map((_, index) => index === 4)), []);
});

test('S2-5 a name longer than 4096 characters is not a span', () => {
  assert.deepEqual(spans([`✔ ${'y'.repeat(4100)}`, ...totals(1), '✔ last (20ms)', ...totals(1), duration]), []);
});

test('S2-6 a summary with no mark before it has no span', () => {
  assert.deepEqual(spans([...totals(1), duration, '✔ a (1ms)', ...totals(1), duration]), []);
});

test('S2-7 the last block is never crossed and its own run is never an end past it', () => {
  assert.deepEqual(spans(spoof, 1), []);
  const context = spanContext(spoof, specRuns(spoof));
  assert.equal(isFeasibleSpan(context, 0, 16), false);
});

test('S2-8 the span name drops the mark and the timing', () => {
  assert.equal(spanName(spoof, 0, 8), ['x', ...totals(1), '✔ last'].join('\n'));
  assert.equal(spanName(spoof, 0, 5), undefined);
});

const feasible = (lines: readonly string[], start: number, end: number) =>
  isFeasibleSpan(spanContext(lines, specRuns(lines)), start, end);
// Lines for one load whose span name is exactly `length` characters; the end line carries the given timing.
const namedSpan = (length: number, timing = '1ms') => {
  const pad = length - ['x', ...totals(1), ''].join('\n').length;
  return ['✔ x', ...totals(1), `${'y'.repeat(pad)} (${timing})`, ...totals(1)];
};

test('S2-9 R1 the failing check covers every block inside the span, not only the last', () => {
  const lines = (first: readonly string[]) => ['✔ x', ...first, '✔ mid', ...totals(1), '✔ e (1ms)', ...totals(1)];
  assert.equal(feasible(lines(totals(1)), 0, 16), true);
  assert.equal(feasible(lines(totals(1, 1)), 0, 16), false);
  assert.deepEqual(spans(lines(totals(1, 1)), 1), [[8, 16]]);
});

test('S2-10 R2 points are counted from the start of the first crossed run, not from line 0', () => {
  const lines = (closing: readonly string[]) => ['✔ p1 (1ms)', '✔ p2 (1ms)', '✔ p3 (1ms)', ...totals(3),
    '✔ s', ...totals(1), '✔ e (1ms)', ...closing];
  assert.equal(feasible(lines(totals(1)), 10, 18), true);
  assert.equal(feasible(lines(totals(2)), 10, 18), false);
});

test('S2-11 R3 a name of exactly 4096 characters is feasible and 4097 is not', () => {
  assert.equal(spanName(namedSpan(4096), 0, 8)?.length, 4096);
  assert.equal(feasible(namedSpan(4096), 0, 8), true);
  assert.equal(spanName(namedSpan(4097), 0, 8)?.length, 4097);
  assert.equal(feasible(namedSpan(4097), 0, 8), false);
});

test('S2-12 R4 the name length counts the timing first group, not the whole end line', () => {
  const lines = namedSpan(4096, '1234567890ms');
  assert.equal(spanName(lines, 0, 8)?.length, 4096);
  assert.equal(feasible(lines, 0, 8), true);
});

test('S2-13 R5 the scan stops past 4160 characters from start to end while the name is short', () => {
  const crossing = (target: number) => {
    const lines = (timing: string) => [`✔ ${'a'.repeat(100)}`, ...totals(1), `e (${timing}ms)`, ...totals(1)];
    const grown = lines('1');
    const timing = '1'.repeat(1 + target - spanContext(grown, specRuns(grown)).chars(0, 8));
    const built = lines(timing);
    assert.equal(spanContext(built, specRuns(built)).chars(0, 8), target);
    assert.ok((spanName(built, 0, 8)?.length ?? Infinity) < 4096);
    return spans(built);
  };
  assert.deepEqual(crossing(4160), [[0, 8]]);
  assert.deepEqual(crossing(4161), []);
});

test('S2-14 R6 a span needs a pass mark at its start, a timing at its end and a block inside', () => {
  assert.equal(feasible(spoof, 0, 8), true);
  assert.equal(feasible(['x', ...spoof.slice(1)], 0, 8), false);
  assert.equal(feasible([...spoof.slice(0, 8), '✔ last', ...spoof.slice(9)], 0, 8), false);
  const noBlockInside = ['✔ p (1ms)', ...totals(1), '✔ a', '✔ b (1ms)', ...totals(1)];
  assert.equal(feasible(noBlockInside, 8, 9), false);
});

test('S2-15 R7 spanName needs a pass mark at its start and an end after its start', () => {
  assert.equal(spanName(['x', ...spoof.slice(1)], 0, 8), undefined);
  assert.equal(spanName(spoof, 8, 8), undefined);
});

test('S2-16 R8 a timed line after the last block crosses nothing and does not throw', () => {
  const lines = [...spoof.slice(0, 16), '✔ tail (1ms)'];
  assert.deepEqual(spans(lines, 1), []);
  assert.deepEqual(spans(lines, 0), [[0, 8]]);
  assert.doesNotThrow(() => feasible(lines, 8, 16));
  assert.equal(feasible(lines, 8, 16), false);
});

test('S2-17 R9 a block keeps at most 4096 spans', () => {
  const lines = [...Array.from({ length: 70 }, () => '✔ s'), ...totals(1),
    ...Array.from({ length: 70 }, () => '✔ e (1ms)'), ...totals(1)];
  assert.equal(spans(lines).length, 4096);
});
