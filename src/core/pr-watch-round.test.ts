import assert from 'node:assert/strict';
import test from 'node:test';
import * as planner from './pr-watch-plan.js';
import type { PrWatchEntry, PrWatchRead, PrWatchTarget } from './pr-watch-plan.js';

const NOW = 1_000_000;
const STEP = 60_000;
const target = (repo: string, pr: number, head = 'a'.repeat(40), mergeSha: string | null = null): PrWatchTarget =>
  Object.freeze({ repo, pr, head, mergeSha });
const entry = (value: PrWatchTarget, attempt = 0, nextCheckAt = NOW, reason: PrWatchEntry['reason'] = 'new'): PrWatchEntry =>
  Object.freeze({ ...value, attempt, nextCheckAt, reason });
const read = (value: PrWatchTarget, attempt: number, result: PrWatchRead['result']): PrWatchRead & { readonly attempt: number } =>
  Object.freeze({ ...value, attempt, result });
type Snapshot = { readonly entries: readonly PrWatchEntry[]; readonly settled: readonly PrWatchTarget[] };
type Round = (previous: Snapshot, targets: readonly PrWatchTarget[] | undefined,
  reads: readonly (PrWatchRead & { readonly attempt: number })[], now: number, intervalMs: number, limit: number) => {
    readonly snapshot: Snapshot; readonly due: readonly PrWatchEntry[]; readonly nextCheckAt: number | null;
  };
const plan = (planner as unknown as { planPrWatchRound: Round }).planPrWatchRound;
const snapshot = (entries: readonly PrWatchEntry[] = [], settled: readonly PrWatchTarget[] = []): Snapshot =>
  Object.freeze({ entries: Object.freeze([...entries]), settled: Object.freeze([...settled]) });

 test('R1 first round reads newly watched targets and preserves metadata-free snapshot', () => {
  const item = target('example/repo', 405);
  const result = plan(snapshot(), [item], [], NOW, STEP, 2);
  assert.deepEqual(result, {
    snapshot: snapshot([entry(item)]), due: [entry(item)], nextCheckAt: NOW,
  });
});

test('R2 only a current matching attempt can settle an earlier pending entry', () => {
  const item = target('example/repo', 405);
  const pending = entry(item, 2, NOW, 'waiting');
  const result = plan(snapshot([pending]), [item], [
    read(item, 1, 'settled'), read(target(item.repo, item.pr, 'b'.repeat(40)), 2, 'settled'),
    read(item, 2, 'settled'), read(item, 2, 'pending'),
  ], NOW, STEP, 4);
  assert.deepEqual(result.snapshot, snapshot([], [item]));
  assert.deepEqual(result.due, []);
  assert.deepEqual(plan(snapshot([], [item, item]), [item], [], NOW, STEP, 4).snapshot.settled, [item]);
});

test('R3 missing targets preserve all state and issue no reads; empty targets retire entries', () => {
  const item = target('example/repo', 405);
  const previous = snapshot([entry(item, 3, NOW + STEP, 'waiting')], [target('example/old', 7, 'c'.repeat(40))]);
  assert.deepEqual(plan(previous, undefined, [], NOW, STEP, 1), { snapshot: previous, due: [], nextCheckAt: null });
  assert.deepEqual(plan(previous, [], [], NOW, STEP, 1), {
    snapshot: snapshot([], previous.settled), due: [], nextCheckAt: null,
  });
});

test('R4 a JSON restart receipt suppresses the exact settled tuple only', () => {
  const item = target('example/repo', 405);
  const otherRepo = target('example/other', 405, item.head, item.mergeSha);
  const changedHead = target(item.repo, item.pr, 'b'.repeat(40));
  const changedMerge = target(item.repo, item.pr, item.head, 'c'.repeat(40));
  const previous = JSON.parse(JSON.stringify(snapshot([], [item]))) as Snapshot;
  assert.deepEqual(plan(previous, [item], [], NOW, STEP, 5).snapshot.entries, []);
  const result = plan(previous, [otherRepo, changedHead], [], NOW, STEP, 5);
  assert.deepEqual(result.snapshot.entries, [entry(otherRepo), entry(changedHead)]);
  assert.deepEqual(result.due, result.snapshot.entries);
  assert.deepEqual(result.snapshot.settled, [item]);
  assert.deepEqual(plan(previous, [changedMerge], [], NOW, STEP, 5).snapshot.entries, [entry(changedMerge)]);
});

test('R5 target duplicates collapse and conflicting tuples for one key are rejected', () => {
  const item = target('example/repo', 405);
  assert.equal(plan(snapshot(), [item, { ...item }], [], NOW, STEP, 1).snapshot.entries.length, 1);
  assert.throws(() => plan(snapshot(), [item, target(item.repo, item.pr, 'b'.repeat(40))], [], NOW, STEP, 1));
});

test('R6 pending and failed reads back off; duplicate reads apply at most once', () => {
  const a = target('example/repo', 405);
  const b = target('example/repo', 406);
  const result = plan(snapshot([entry(a), entry(b)]), [a, b], [read(a, 0, 'pending'), read(a, 0, 'read-failed')], NOW, STEP, 1);
  assert.deepEqual(result.snapshot.entries, [entry(a, 1, NOW + STEP, 'waiting'), entry(b)]);
  assert.deepEqual(result.due, [entry(b)]);
  assert.equal(result.nextCheckAt, NOW);
  const failed = plan(snapshot([entry(b)]), [b], [read(b, 0, 'read-failed')], NOW, STEP, 1);
  assert.deepEqual(failed.snapshot.entries, [entry(b, 1, NOW + STEP, 'read-failed')]);
  assert.deepEqual(failed.due, []);
});

test('R7 due ordering and zero limit retain future schedules', () => {
  const a = target('example/repo', 405);
  const b = target('example/repo', 406);
  const c = target('example/repo', 407);
  const result = plan(snapshot([entry(a, 1, NOW + STEP, 'waiting'), entry(b), entry(c, 2, NOW - 1, 'read-failed')]), [a, b, c], [], NOW, STEP, 1);
  assert.deepEqual(result.due, [entry(c, 2, NOW - 1, 'read-failed')]);
  assert.equal(result.nextCheckAt, NOW - 1);
  assert.deepEqual(plan(snapshot(), [b], [], NOW, STEP, 0).due, []);
});

test('R8 invalid clock, interval, limit, and retry overflow are rejected without input mutation', () => {
  const item = target('example/repo', 405);
  const entries = [entry(item)];
  const previous = snapshot(entries);
  assert.throws(() => plan(previous, [item], [], -1, STEP, 1));
  assert.throws(() => plan(previous, [item], [], NOW, 0, 1));
  assert.throws(() => plan(previous, [item], [], NOW, STEP, -1));
  assert.throws(() => plan(previous, [item], [read(item, 0, 'pending')], Number.MAX_SAFE_INTEGER, 1, 1));
  assert.deepEqual(entries, [entry(item)]);
  assert.deepEqual(previous, snapshot([entry(item)]));
  assert.deepEqual(plan(snapshot(), [item], [], 0, STEP, 0), {
    snapshot: snapshot([entry(item, 0, 0)]), due: [], nextCheckAt: 0,
  });
});
