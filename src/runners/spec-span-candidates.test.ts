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
