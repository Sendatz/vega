import assert from 'node:assert/strict';
import test from 'node:test';
import { applyPrWatchRead, type PrWatchEntry, type PrWatchRead } from './pr-watch-plan.js';

const NOW = 1_000_000;
const STEP = 60_000;
const REPO = 'example/repo';
const head = (pr: number): string => String(pr % 10).repeat(40);
const entry = (pr: number, attempt = 1, extra: Partial<PrWatchEntry> = {}): PrWatchEntry =>
  Object.freeze({ repo: REPO, pr, head: head(pr), mergeSha: null, attempt, nextCheckAt: NOW - 1, reason: 'waiting', ...extra });
const read = (pr: number, result: PrWatchRead['result'], extra: Partial<PrWatchRead> = {}): PrWatchRead =>
  Object.freeze({ repo: REPO, pr, head: head(pr), mergeSha: null, result, ...extra });
const list = (): readonly PrWatchEntry[] => Object.freeze([entry(405), entry(407, 3), entry(410, 0, { reason: 'new' })]);

test('D1 a pending read schedules only that entry', () => {
  const entries = list();
  const result = applyPrWatchRead(entries, read(407, 'pending'), NOW, STEP);
  assert.deepEqual(result, [entries[0], { ...entry(407, 4), nextCheckAt: NOW + STEP, reason: 'waiting' }, entries[2]]);
  assert.equal(result[0], entries[0]);
  assert.equal(result[2], entries[2]);
});

test('D2 a failed read marks only that entry and leaves the others due', () => {
  const entries = list();
  const result = applyPrWatchRead(entries, read(405, 'read-failed'), NOW, STEP);
  assert.deepEqual(result, [{ ...entry(405, 2), nextCheckAt: NOW + STEP, reason: 'read-failed' }, entries[1], entries[2]]);
});

test('D3 a settled read removes the entry and keeps the order of the rest', () => {
  const entries = list();
  assert.deepEqual(applyPrWatchRead(entries, read(405, 'settled'), NOW, STEP), [entries[1], entries[2]]);
});

test('D4 a read for an old head changes nothing', () => {
  const entries = list();
  assert.deepEqual(applyPrWatchRead(entries, read(407, 'settled', { head: 'f'.repeat(40) }), NOW, STEP), entries);
});

test('D5 a read taken before the merge changes nothing once the entry has a merge SHA', () => {
  const entries = Object.freeze([entry(405, 1, { mergeSha: 'c'.repeat(40) })]);
  assert.deepEqual(applyPrWatchRead(entries, read(405, 'pending'), NOW, STEP), entries);
});

test('D6 a read for another repository changes nothing', () => {
  const entries = list();
  assert.deepEqual(applyPrWatchRead(entries, read(405, 'settled', { repo: 'example/other' }), NOW, STEP), entries);
});

test('D7 a read for a PR that is not watched changes nothing', () => {
  const entries = list();
  assert.deepEqual(applyPrWatchRead(entries, read(499, 'read-failed'), NOW, STEP), entries);
});

test('D8 the next check counts from now, not from the previous check time', () => {
  const entries = Object.freeze([entry(405, 1, { nextCheckAt: NOW - 500_000 })]);
  assert.deepEqual(applyPrWatchRead(entries, read(405, 'pending'), NOW, STEP), [{ ...entry(405, 2), nextCheckAt: NOW + STEP }]);
});

test('D9 a zero interval makes the entry due now', () => {
  const entries = Object.freeze([entry(405)]);
  assert.deepEqual(applyPrWatchRead(entries, read(405, 'pending'), NOW, 0), [{ ...entry(405, 2), nextCheckAt: NOW }]);
});

test('D10 a new entry becomes waiting after a pending read', () => {
  const entries = Object.freeze([entry(410, 0, { reason: 'new', nextCheckAt: NOW })]);
  assert.deepEqual(applyPrWatchRead(entries, read(410, 'pending'), NOW, STEP),
    [{ ...entry(410, 1), nextCheckAt: NOW + STEP, reason: 'waiting' }]);
});

test('D11 a head that differs only in case changes nothing', () => {
  const entries = Object.freeze([entry(405, 1, { head: 'a'.repeat(40) })]);
  assert.deepEqual(applyPrWatchRead(entries, read(405, 'settled', { head: 'A'.repeat(40) }), NOW, STEP), entries);
});

test('D12 a read for another PR with the same head changes only that PR', () => {
  const entries = Object.freeze([entry(405), entry(415)]);
  const result = applyPrWatchRead(entries, read(415, 'pending'), NOW, STEP);
  assert.deepEqual(result, [entries[0], { ...entry(415, 2), nextCheckAt: NOW + STEP }]);
  assert.equal(result[0], entries[0]);
});

test('D13 a read for an unwatched PR whose head is watched changes nothing', () => {
  const entries = Object.freeze([entry(405)]);
  assert.deepEqual(applyPrWatchRead(entries, read(425, 'settled'), NOW, STEP), entries);
});
