import assert from 'node:assert/strict';
import test from 'node:test';
import { rebuildPrWatch, type PrWatchEntry, type PrWatchTarget } from './pr-watch-plan.js';

const NOW = 1_000_000;
const REPO = 'example/repo';
const head = (pr: number): string => String(pr % 10).repeat(40);
const target = (pr: number, extra: Partial<PrWatchTarget> = {}): PrWatchTarget =>
  Object.freeze({ repo: REPO, pr, head: head(pr), mergeSha: null, ...extra });
const fresh = (pr: number, reason: PrWatchEntry['reason'] = 'new', extra: Partial<PrWatchTarget> = {}): PrWatchEntry =>
  ({ ...target(pr, extra), attempt: 0, nextCheckAt: NOW, reason });
const waiting = (pr: number, attempt: number, nextCheckAt: number): PrWatchEntry =>
  Object.freeze({ ...target(pr), attempt, nextCheckAt, reason: 'waiting' });
const frozen = <T>(items: readonly T[]): readonly T[] => Object.freeze([...items]);

test('W1 every target is new on the first round, in target order', () => {
  const targets = frozen([405, 406, 407, 408, 409].map((pr) => target(pr)));
  assert.deepEqual(rebuildPrWatch([], targets, NOW), [405, 406, 407, 408, 409].map((pr) => fresh(pr)));
});

test('W2 waiting entries are kept as they are, finished ones drop out, #410 and #411 join', () => {
  const previous = frozen([waiting(405, 2, NOW + 60_000), waiting(406, 1, NOW), waiting(407, 3, NOW - 5),
    waiting(408, 1, NOW + 1), waiting(409, 1, NOW + 60_000)]);
  const targets = frozen([405, 407, 409, 410, 411].map((pr) => target(pr)));
  const result = rebuildPrWatch(previous, targets, NOW);
  assert.deepEqual(result, [previous[0], previous[2], previous[4], fresh(410), fresh(411)]);
  assert.equal(result[0], previous[0]);
  assert.equal(result[1], previous[2]);
});

test('W3 a new head restarts the entry as changed', () => {
  const previous = frozen([waiting(405, 2, NOW + 60_000)]);
  const moved = { head: 'f'.repeat(40) };
  assert.deepEqual(rebuildPrWatch(previous, [target(405, moved)], NOW), [fresh(405, 'changed', moved)]);
});

test('W4 a merge SHA that appears restarts the entry as changed', () => {
  const previous = frozen([waiting(405, 2, NOW + 60_000)]);
  const merged = { mergeSha: 'c'.repeat(40) };
  assert.deepEqual(rebuildPrWatch(previous, [target(405, merged)], NOW), [fresh(405, 'changed', merged)]);
});

test('W5 the same PR number in another repository is a separate new entry', () => {
  const previous = frozen([waiting(405, 2, NOW + 60_000)]);
  const other = { repo: 'example/other' };
  assert.deepEqual(rebuildPrWatch(previous, [target(405, other), target(405)], NOW), [fresh(405, 'new', other), previous[0]]);
});

test('W6 a repeated target keeps only its first occurrence', () => {
  const moved = { head: 'e'.repeat(40) };
  assert.deepEqual(rebuildPrWatch([], [target(410), target(410, moved)], NOW), [fresh(410)]);
});

test('W7 the result follows the target order without sorting', () => {
  const previous = frozen([waiting(405, 1, NOW + 1)]);
  assert.deepEqual(rebuildPrWatch(previous, [target(411), target(405)], NOW), [fresh(411), previous[0]]);
});

test('W8 no targets drop every previous entry', () => {
  assert.deepEqual(rebuildPrWatch(frozen([waiting(405, 1, NOW)]), [], NOW), []);
});

test('W9 repository names are matched exactly', () => {
  const previous = frozen([waiting(405, 1, NOW + 1)]);
  const upper = { repo: 'Example/Repo' };
  assert.deepEqual(rebuildPrWatch(previous, [target(405, upper)], NOW), [fresh(405, 'new', upper)]);
});

test('W10 a kept entry keeps an overdue check time and its attempt', () => {
  const previous = frozen([waiting(405, 4, NOW - 30_000)]);
  assert.deepEqual(rebuildPrWatch(previous, [target(405)], NOW), [waiting(405, 4, NOW - 30_000)]);
});

test('W11 heads are matched exactly', () => {
  const previous = frozen([{ ...waiting(405, 1, NOW + 1), head: 'a'.repeat(40) }]);
  const upper = { head: 'A'.repeat(40) };
  assert.deepEqual(rebuildPrWatch(previous, [target(405, upper)], NOW), [fresh(405, 'changed', upper)]);
});

test('W12 the time is taken from the argument', () => {
  assert.deepEqual(rebuildPrWatch([], [target(410)], 7), [{ ...target(410), attempt: 0, nextCheckAt: 7, reason: 'new' }]);
});
