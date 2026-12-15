import assert from 'node:assert/strict';
import test from 'node:test';
import { applyPrWatchRead, duePrWatch, rebuildPrWatch, type PrWatchEntry, type PrWatchTarget } from './pr-watch-plan.js';

const NOW = 1_000_000;
const STEP = 60_000;
const REPO = 'example/repo';
const target = (pr: number): PrWatchTarget => Object.freeze({ repo: REPO, pr, head: String(pr % 10).repeat(40), mergeSha: null });
const at = (pr: number, nextCheckAt: number, reason: PrWatchEntry['reason'] = 'waiting'): PrWatchEntry =>
  Object.freeze({ ...target(pr), attempt: 1, nextCheckAt, reason });
const prs = (entries: readonly PrWatchEntry[]): number[] => entries.map(({ pr }) => pr);

function scenario(): readonly PrWatchEntry[] {
  let entries = rebuildPrWatch([], [405, 406, 407, 408, 409].map(target), NOW - STEP);
  for (const pr of [405, 406, 407, 408, 409]) {
    entries = applyPrWatchRead(entries, { ...target(pr), result: pr === 406 || pr === 408 ? 'settled' : 'pending' }, NOW, STEP);
  }
  return rebuildPrWatch(entries, [405, 407, 409, 410, 411].map(target), NOW);
}

test('U1 after #406 and #408 finish, the next round fetches the 2 added PRs', () => {
  assert.deepEqual(prs(duePrWatch(scenario(), NOW, 5)), [410, 411]);
});

test('U2 one interval later every watched PR is due, earliest first', () => {
  assert.deepEqual(prs(duePrWatch(scenario(), NOW + STEP, 10)), [410, 411, 405, 407, 409]);
});

test('U3 an entry due exactly now is included', () => {
  assert.deepEqual(prs(duePrWatch([at(405, NOW)], NOW, 1)), [405]);
});

test('U4 an entry due one millisecond later is not included', () => {
  assert.deepEqual(prs(duePrWatch([at(405, NOW + 1)], NOW, 1)), []);
});

test('U5 the earliest check time comes first', () => {
  assert.deepEqual(prs(duePrWatch([at(407, NOW - 1), at(405, NOW - 9)], NOW, 2)), [405, 407]);
});

test('U6 equal check times keep the input order', () => {
  assert.deepEqual(prs(duePrWatch([at(409, NOW), at(405, NOW), at(407, NOW)], NOW, 3)), [409, 405, 407]);
});

test('U7 the limit keeps the earliest entries', () => {
  assert.deepEqual(prs(duePrWatch([at(409, NOW - 1), at(405, NOW - 3), at(407, NOW - 2)], NOW, 2)), [405, 407]);
});

test('U8 a zero limit returns nothing', () => {
  assert.deepEqual(duePrWatch([at(405, NOW)], NOW, 0), []);
});

test('U9 a negative limit returns nothing', () => {
  assert.deepEqual(duePrWatch([at(405, NOW), at(407, NOW)], NOW, -1), []);
});

test('U10 a failed read does not hold back the other due entries', () => {
  assert.deepEqual(prs(duePrWatch([at(405, NOW - 1, 'read-failed'), at(407, NOW - 1)], NOW, 2)), [405, 407]);
});

test('U11 the input array is not reordered', () => {
  const entries = Object.freeze([at(407, NOW - 1), at(405, NOW - 2)]);
  assert.deepEqual(prs(duePrWatch(entries, NOW, 2)), [405, 407]);
  assert.deepEqual(prs(entries), [407, 405]);
});

test('U12 due entries are returned unchanged', () => {
  const entry = at(405, NOW - 1, 'read-failed');
  assert.equal(duePrWatch([entry], NOW, 1)[0], entry);
});
