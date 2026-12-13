import assert from 'node:assert/strict';
import test from 'node:test';
import { possibleSplitLoads, unresolvedLoadLimits } from './possible-split-loads.js';

const none = new Set<number>();
const unruled = new Set<string>();

function count(lines: readonly string[], fileLoads = none, ruledOut = unruled): readonly number[] {
  return possibleSplitLoads(lines, fileLoads, ruledOut);
}

test('counts nothing for empty input or labels that cross no point line', () => {
  assert.deepEqual(count([]), []);
  assert.deepEqual(count(['✔ a (1ms)', 'plain', 'b (2ms)']), [0, 0, 0]);
  assert.deepEqual(count(['✔ a', 'plain', 'b (1.5ms)']), [0, 0, 0]);
});

test('counts a label whose closing line is the point it crosses', () => {
  assert.deepEqual(count(['✔ a', '✔ b (1ms)']), [0, 1]);
  assert.deepEqual(count(['✔ a', '  ✖ b', 'c (1ms)']), [0, 0, 1]);
});

test('skips only the exact ruled out span and keeps an alternative start', () => {
  const lines = ['✔ a', '✔ b', '✔ c (1ms)'];
  assert.deepEqual(count(lines, none, new Set(['0:2'])), [0, 0, 1]);
  assert.deepEqual(count(lines, none, new Set(['1:2'])), [0, 0, 1]);
  assert.deepEqual(count(lines, none, new Set(['0:2', '1:2'])), [0, 0, 0]);
  assert.deepEqual(count([...lines, 'd (1ms)'], none, new Set(['0:2', '1:2'])), [0, 0, 0, 1]);
});

test('drops label starts that precede a confirmed blanked file load', () => {
  assert.deepEqual(count(['✔ a', '', '✖ b', 'c (1ms)'], new Set([1])), [0, 0, 0, 0]);
  assert.deepEqual(count(['✔ a', '', '✔ b', '✔ c (1ms)'], new Set([1])), [0, 0, 0, 1]);
});

test('counts a bare checkmark label left by a name that starts with a line feed', () => {
  assert.deepEqual(count(['✔ ', '✔ a.test.js (1ms)']), [0, 1]);
});

test('counts two disjoint spans cumulatively without reusing a closing line', () => {
  assert.deepEqual(count(['✔ a', '✔ b (1ms)', '✔ c (1ms)', '✔ d', '✔ e (1ms)']), [0, 1, 1, 1, 2]);
});

test('leaves counts for a prefix unchanged when input is appended and does not mutate input', () => {
  const lines = Object.freeze(['✔ a', '✔ b (1ms)', '', '✔ c', '✖ d', 'e (1ms)']);
  const fileLoads = new Set([2]);
  const ruledOut = new Set(['3:5']);
  const whole = count(lines, fileLoads, ruledOut);
  for (let length = 0; length <= lines.length; length += 1) {
    assert.deepEqual(count(lines.slice(0, length), fileLoads, ruledOut), whole.slice(0, length));
  }
  assert.deepEqual([...fileLoads], [2]);
  assert.deepEqual([...ruledOut], ['3:5']);
});

const kinds = [
  { text: '✔ ', start: true, point: true, end: false },
  { text: '✔ a (1ms)', start: true, point: true, end: true },
  { text: '✖ b', start: false, point: true, end: false },
  { text: 'c (1ms)', start: false, point: false, end: true },
  { text: 'plain', start: false, point: false, end: false },
];

function mostDisjointSpans(
  lines: readonly (typeof kinds)[number][],
  fileLoads: ReadonlySet<number>,
  ruledOut: ReadonlySet<string>,
): readonly number[] {
  const most: number[] = [];
  lines.forEach((closing, end) => {
    let best = most[end - 1] ?? 0;
    lines.slice(0, end).forEach((opening, start) => {
      const inside = lines.slice(start + 1, end + 1);
      const barred = inside.some((_, offset) => fileLoads.has(start + 1 + offset));
      if (opening.start && closing.end && inside.some((line) => line.point) && !barred && !ruledOut.has(`${start}:${end}`)) {
        best = Math.max(best, 1 + (most[start - 1] ?? 0));
      }
    });
    most.push(best);
  });
  return most;
}

function sequences(length: number): readonly (typeof kinds)[] {
  if (length === 0) return [[]];
  return sequences(length - 1).flatMap((head) => kinds.map((kind) => [...head, kind]));
}

test('agrees with an exhaustive interval oracle on short inputs', () => {
  const length = 5;
  const spans = ['0:1', '0:2', '1:3', '0:4', '2:4', '3:4'];
  const ruledOutSets = [unruled, ...spans.map((span) => new Set([span])), new Set(spans)];
  for (const sequence of sequences(length)) {
    const lines = sequence.map((kind) => kind.text);
    for (let mask = 0; mask < 1 << length; mask += 1) {
      const fileLoads = new Set([...lines.keys()].filter((index) => (mask & (1 << index)) !== 0));
      for (const ruledOut of ruledOutSets) {
        const actual = count(lines, fileLoads, ruledOut);
        const expected = mostDisjointSpans(sequence, fileLoads, ruledOut);
        if (actual.join() !== expected.join()) {
          assert.deepEqual(actual, expected, JSON.stringify({ lines, fileLoads: [...fileLoads], ruledOut: [...ruledOut] }));
        }
      }
    }
  }
});

function limitsByPrefix(
  surpluses: readonly number[],
  possible: readonly number[],
  foldedPoints: ReadonlySet<number>,
  skippedFrom: number,
): readonly number[] {
  return surpluses.map((surplus, index) => {
    const folded = surpluses.slice(0, index + 1).filter((_, point) => foldedPoints.has(point)).length;
    const limit = Math.min(surplus - folded, possible[index] ?? 0);
    return index >= skippedFrom && limit > 0 ? limit : 0;
  });
}

test('limits nothing for empty input', () => {
  assert.deepEqual(unresolvedLoadLimits([], [], new Set(), 0), []);
  assert.deepEqual(unresolvedLoadLimits([], [1], new Set([0]), 0), []);
});

test('never limits below zero or above the possible loads', () => {
  assert.deepEqual(unresolvedLoadLimits([-2, 0, 1, 5], [3, 3, 3, 3], new Set(), 0), [0, 0, 1, 3]);
  assert.deepEqual(unresolvedLoadLimits([0], [1], new Set([0]), 0), [0]);
});

test('treats a missing possible count as no possible load', () => {
  assert.deepEqual(unresolvedLoadLimits([2, 2, 2], [1], new Set(), 0), [1, 0, 0]);
});

test('starts limiting at the exact first skipped line', () => {
  assert.deepEqual(unresolvedLoadLimits([2, 2, 2, 2], [2, 2, 2, 2], new Set(), 2), [0, 0, 2, 2]);
  assert.deepEqual(unresolvedLoadLimits([2, 2], [2, 2], new Set(), 2), [0, 0]);
});

test('subtracts folded points before and at the first skipped line, inclusively', () => {
  assert.deepEqual(unresolvedLoadLimits([4, 4, 4, 4], [4, 4, 4, 4], new Set([0, 2]), 2), [0, 0, 2, 2]);
  assert.deepEqual(unresolvedLoadLimits([4, 4, 4], [4, 4, 4], new Set([1]), 0), [4, 3, 3]);
});

function arrays(values: readonly number[], length: number): readonly (readonly number[])[] {
  if (length === 0) return [[]];
  return arrays(values, length - 1).flatMap((head) => values.map((value) => [...head, value]));
}

test('agrees with a from-scratch prefix oracle and ignores later input', () => {
  const length = 3;
  const possibles = [0, 1, 2, 3].flatMap((size) => arrays([0, 1, 3], size));
  for (const surpluses of arrays([-1, 0, 2, 4], length)) {
    for (const possible of possibles) {
      for (let mask = 0; mask < 1 << (length + 1); mask += 1) {
        const foldedPoints = new Set([0, 1, 2, 3].filter((index) => (mask & (1 << index)) !== 0));
        for (let skippedFrom = 0; skippedFrom <= length + 1; skippedFrom += 1) {
          const input = JSON.stringify({ surpluses, possible, foldedPoints: [...foldedPoints], skippedFrom });
          const whole = unresolvedLoadLimits(surpluses, possible, foldedPoints, skippedFrom);
          assert.deepEqual(whole, limitsByPrefix(surpluses, possible, foldedPoints, skippedFrom), input);
          for (let size = 0; size < length; size += 1) {
            const prefix = unresolvedLoadLimits(surpluses.slice(0, size), possible.slice(0, size), foldedPoints, skippedFrom);
            assert.deepEqual(prefix, whole.slice(0, size), input);
          }
        }
      }
    }
  }
});
