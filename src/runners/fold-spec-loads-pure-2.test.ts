import assert from 'node:assert/strict';

import { test } from 'node:test';

import { crossingBudget, foldSplitFileLoads, foldSplitLabels, spendCrossing } from './fold-spec-loads.js';

import type { NamesFile } from './report-files.js';

import { splitReportLines } from './report-lines.js';

import { fold, knownFiles, noisyLines, probesSpent, splitLoads, summary } from './fold-spec-loads.test.fixture.js';

test('folds 32 crossing names and counts the 33rd as unresolved at the summary end', () => {
  const within = splitLoads(32);
  const resolved = fold([...within.printed, ...summary(32)], knownFiles(...within.names));
  assert.equal(resolved.fileLoads.size, 32);
  assert.equal(resolved.limitAtEnd, 0);

  const beyond = splitLoads(33);
  const unresolved = fold([...beyond.printed, ...summary(33)], knownFiles(...beyond.names));
  assert.equal(unresolved.fileLoads.size, 32);
  assert.deepEqual(unresolved.lines.slice(64, 66), ['✔ load32 (1ms)', '✔ end32 (9ms)']);
  assert.equal(unresolved.limitAtEnd, 1);
  assert.equal(unresolved.fileLoads.size + (unresolved.limitAtEnd ?? 0), 33);

  const beside = fold([...beyond.printed, '✔ genuine (2ms)', ...summary(34)], knownFiles(...beyond.names));
  assert.equal(beside.loadLimits.length, beside.lines.length);
  assert.ok(beside.fileLoads.size + (beside.limitAtEnd ?? Number.NaN) < 34);
});

test('rules a printed label out only when its spellings are known to be absent', () => {
  const absent = fold(probesSpent, () => false);
  assert.equal(absent.limitAtEnd, 1);

  const unknown = fold(probesSpent, (_, whenExhausted = true) => whenExhausted);
  assert.deepEqual(unknown.lines, probesSpent);
  assert.deepEqual([...unknown.fileLoads], []);
  assert.equal(unknown.limitAtEnd, 2);
});

test('rules nothing out when the raw lines do not align with the report lines', () => {
  const source = splitReportLines(`${probesSpent.join('\n')}\r`);
  const result = foldSplitFileLoads(probesSpent, source, () => false);
  assert.equal(result.loadLimits[probesSpent.length - 1], 2);
});

test('keeps a report with many genuine tests proven beside noisy printed lines', () => {
  const noise = Array.from({ length: 40 }, (_, index) => `✔ printed ${index} (1ms)`);
  const real = Array.from({ length: 100 }, (_, index) => `✔ real ${index} (1ms)`);
  const result = fold([...noise, ...real, ...summary(100)], () => false);
  assert.deepEqual(result.lines, result.input);
  assert.deepEqual([...result.fileLoads], []);
  assert.ok((result.limitAtEnd ?? Number.NaN) <= 40);
});

test('joins names up to 4096 characters and no further', () => {
  for (const [length, folded] of [[4096, 1], [4097, 0]] as const) {
    const name = `${'a'.repeat(length)}\nend`;
    const result = fold([...`✔ ${name} (9ms)`.split('\n'), ...summary(1)], knownFiles(name));
    assert.equal(result.fileLoads.size, folded, `${length}`);
  }
});

test('asks about the same names in the same order and about at most 32 crossing names', () => {
  const loads = splitLoads(40);
  const run = () => {
    const asked: string[] = [];
    const known = knownFiles(...loads.names);
    fold([...loads.printed, ...summary(40)], (name) => {
      asked.push(name);
      return known(name);
    });
    return asked;
  };
  const first = run();
  assert.deepEqual(run(), first);
  assert.deepEqual([...new Set(first)], loads.names.slice(0, 32));
});

test('S4-1 the exported fold is the label fold with a fresh budget', () => {
  const { lines, source } = noisyLines();
  for (const namesFile of [knownFiles(), knownFiles('start\n✔ p0 (1ms)\n✔ p1 (1ms)\n✔ p2 (1ms)\n✔ p3 (1ms)\nend')]) {
    assert.deepEqual(foldSplitLabels(lines, source, namesFile), foldSplitFileLoads(lines, source, namesFile));
  }
});

test('S4-2 a span already paid for is free, and the budget never goes below zero', () => {
  const budget = crossingBudget(2);
  assert.equal(spendCrossing(budget, 0, 5), true);
  assert.equal(spendCrossing(budget, 0, 5), true);
  assert.equal(budget.left, 1);
  assert.equal(spendCrossing(budget, 1, 5), true);
  assert.equal(spendCrossing(budget, 2, 5), false);
  assert.equal(budget.left, 0);
});

test('S4-3 a second fold sharing the budget pays nothing for spans the first one probed', () => {
  const { lines, source } = noisyLines();
  const budget = crossingBudget();
  foldSplitLabels(lines, source, knownFiles(), budget);
  const left = budget.left;
  assert.ok(left < 32);
  foldSplitLabels(lines, source, knownFiles(), budget);
  assert.equal(budget.left, left);
});

test('S4-4 an empty budget leaves crossing labels unresolved as base does when it runs out', () => {
  const { lines, source } = noisyLines();
  const spent = foldSplitLabels(lines, source, knownFiles(), crossingBudget(0));
  assert.ok((spent.loadLimits.at(-1) ?? 0) > 0);
  assert.equal(foldSplitLabels(lines, source, knownFiles(), crossingBudget()).loadLimits.at(-1), 0);
});

test('S4-5 refused lookups leave later points unresolved only when asked', () => {
  const { lines, source } = noisyLines();
  const refusing: NamesFile = (_name, whenExhausted = true) => whenExhausted;
  assert.equal(foldSplitLabels(lines, source, refusing).loadLimits.at(-1), foldSplitFileLoads(lines, source, refusing).loadLimits.at(-1));
  assert.ok((foldSplitLabels(lines, source, refusing, crossingBudget(), true).loadLimits.at(-1) ?? 0) > 0);
});
