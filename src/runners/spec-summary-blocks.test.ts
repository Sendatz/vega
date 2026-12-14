import assert from 'node:assert/strict';
import { test } from 'node:test';
import { specRuns, specSummaryBlocks } from './spec-summary-blocks.js';

const totals = (tests: number, options: { suites?: number | null; pass?: number; fail?: number } = {}) => [
  `ℹ tests ${tests}`,
  ...(options.suites === null ? [] : [`ℹ suites ${options.suites ?? 0}`]),
  `ℹ pass ${options.pass ?? tests}`,
  `ℹ fail ${options.fail ?? 0}`,
  'ℹ cancelled 0',
  'ℹ skipped 0',
  'ℹ todo 0',
];
const duration = 'ℹ duration_ms 3';

test('S1-1 a framed one-test run is one block', () => {
  const [block] = specSummaryBlocks(['✔ a (1ms)', ...totals(1), duration]);
  assert.deepEqual(block, { index: 1, end: 7, count: 1, pass: 1, totals: '1,1,0,0,0,0', failing: false, framed: true });
});

test('S1-2 a block without a suites line ends one line earlier', () => {
  const [block] = specSummaryBlocks(['✔ a (1ms)', ...totals(1, { suites: null })]);
  assert.equal(block?.end, 6);
  assert.equal(block?.framed, false);
});

test('S1-3 an incomplete block is not a block', () => {
  assert.deepEqual(specSummaryBlocks(['✔ a (1ms)', ...totals(1).slice(0, -1)]), []);
});

test('S1-4 fail or cancelled above zero marks a failing block', () => {
  assert.equal(specSummaryBlocks(['✖ a (1ms)', ...totals(1, { pass: 0, fail: 1 })])[0]?.failing, true);
});

test('S1-5 an embedded summary without a duration line is impossible in a framed stream', () => {
  const runs = specRuns(['✔ x', ...totals(1), '✔ last (2ms)', ...totals(1), duration]);
  assert.deepEqual(runs.blocks.map((block) => block.index), [1, 9]);
  assert.equal(runs.agree, true);
  assert.deepEqual(runs.deficit, [false, false]);
  assert.deepEqual(runs.impossible, [true, false]);
});

test('S1-6 a suite closer is not a point, and suites are counted', () => {
  const runs = specRuns(['▶ s', '  ✔ t (1ms)', '✔ s (2ms)', ...totals(1, { suites: 1 }), duration]);
  assert.equal(runs.blocks[0]?.count, 2);
  assert.deepEqual([...runs.closers], [2]);
  assert.equal(runs.points(0, 3), 2);
  assert.deepEqual(runs.deficit, [false]);
});

test('S1-7 a printed summary with no points before it is a deficit', () => {
  const runs = specRuns([...totals(2), duration, '✔ a (1ms)', '✔ b (1ms)', ...totals(2), duration]);
  assert.deepEqual(runs.deficit, [true, false]);
  assert.deepEqual(runs.impossible, [true, false]);
});

test('S1-8 different totals do not agree, and an unframed last block frames nothing', () => {
  const runs = specRuns(['✔ a (1ms)', ...totals(1), '✔ b (1ms)', '✔ c (1ms)', ...totals(2)]);
  assert.equal(runs.agree, false);
  assert.deepEqual(runs.impossible, [false, false]);
  assert.equal(runs.blockAfter(0), 0);
  assert.equal(runs.blockAfter(8), 1);
});
