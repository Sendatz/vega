import assert from 'node:assert/strict';
import test from 'node:test';
import { planNextRound } from './next-plan.js';
import type { RoundSnapshot } from './round-snapshot.js';
import type { NoticeState } from './notice-state.js';
import type { PrWatchEntry, PrWatchTarget } from './pr-watch-plan.js';
import type { RankedReady, RoundLedger } from './work-round.js';

const NOW = 1_000_000;
const INTERVAL = 60_000;
const HEAD = 'a'.repeat(40);
const target = (pr: number, head = HEAD): PrWatchTarget => ({ repo: 'example/repo', pr, head, mergeSha: null });
const entry = (pr: number, nextCheckAt = NOW, reason: PrWatchEntry['reason'] = 'waiting', head = HEAD): PrWatchEntry =>
  ({ ...target(pr, head), attempt: 1, nextCheckAt, reason });
const candidate = (id: string, extra: Partial<RankedReady> = {}): RankedReady =>
  ({ id, priority: 0, queuedAt: 0, dependsOn: [], ownedPaths: [`src/${id}.ts`], approved: true, ...extra });
const ledger = (id: string, state: RoundLedger['state'], extra: Partial<RoundLedger> = {}): RoundLedger =>
  ({ id, state, stage: 'implement', ownedPaths: [`src/${id}.ts`], ...extra });
const notice = (targetId: string, decision = 'failed'): NoticeState =>
  ({ target: targetId, sha: HEAD, attempt: 1, decision });

function snapshot(overrides: Partial<RoundSnapshot> = {}): RoundSnapshot {
  return {
    schemaVersion: 1,
    repo: 'example/repo',
    generation: 1,
    revision: 0,
    now: NOW,
    intervalMs: INTERVAL,
    watchLimit: 2,
    work: {
      capacity: { design: 1, implement: 2, 'full-check': 1, review: 1, land: 1 },
      candidates: [], ledger: [], queued: [],
    },
    watch: { previous: { entries: [], settled: [] }, targets: [], reads: [] },
    notices: { observed: [], delivered: [] },
    ...overrides,
  };
}

test('empty input is deterministic needs-work with no extra output fields', () => {
  const input = snapshot();
  const before = JSON.stringify(input);
  const first = planNextRound(input);
  assert.deepEqual(first, planNextRound(input));
  assert.equal(JSON.stringify(first), JSON.stringify(planNextRound(input)));
  assert.deepEqual(Object.keys(first), ['schemaVersion', 'repo', 'generation', 'revision', 'now', 'readOnly', 'work', 'watch', 'notices', 'status', 'nextCheckAt', 'waitingFor']);
  assert.equal(first.status, 'needs-work');
  assert.equal(first.nextCheckAt, null);
  assert.equal(first.now, NOW);
  assert.deepEqual(first.waitingFor, ['empty']);
  assert.equal(first.readOnly, true);
  assert.equal(JSON.stringify(input), before);
});

test('done candidates and settled receipts are finished across JSON round trips', () => {
  const done = snapshot({
    work: {
      capacity: { design: 1, implement: 1, 'full-check': 1, review: 1, land: 1 },
      candidates: [candidate('finished')], ledger: [ledger('finished', 'done')], queued: [],
    },
  });
  assert.equal(planNextRound(done).status, 'complete');
  const watched = snapshot({ watch: { previous: { entries: [], settled: [target(7)] }, targets: [target(7)], reads: [] } });
  assert.equal(planNextRound(JSON.parse(JSON.stringify(watched)) as unknown).status, 'complete');
});

test('unregistered candidates and held work are blocked', () => {
  const unregistered = snapshot({ work: {
    capacity: { design: 1, implement: 1, 'full-check': 1, review: 1, land: 1 },
    candidates: [candidate('unapproved', { approved: false })], ledger: [], queued: [],
  } });
  assert.equal(planNextRound(unregistered).status, 'blocked');
  assert.deepEqual(planNextRound(unregistered).waitingFor, ['candidates-blocked']);
  const held = snapshot({ work: {
    capacity: { design: 1, implement: 1, 'full-check': 1, review: 1, land: 1 },
    candidates: [], ledger: [ledger('hold', 'held')], queued: [],
  } });
  assert.equal(planNextRound(held).status, 'blocked');
  assert.deepEqual(planNextRound(held).waitingFor, ['held']);
});

test('ready work remains visible with unreadable, failed watch state and an unconfirmed notice', () => {
  const failed = entry(4, NOW - 1, 'read-failed');
  const input = snapshot({
    work: {
      capacity: { design: 1, implement: 1, 'full-check': 1, review: 1, land: 1 },
      candidates: [candidate('disjoint')], ledger: [], queued: [],
    },
    watch: { previous: { entries: [failed], settled: [] }, targets: null, reads: [] },
    notices: { observed: [notice('job')], delivered: [] },
  });
  const result = planNextRound(input);
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.work.first, { id: 'disjoint', stage: 'implement' });
  assert.equal(result.watch.readable, false);
  assert.deepEqual(result.watch.snapshot.entries, [failed]);
  assert.deepEqual(result.waitingFor, ['work-ready', 'watch-pending', 'watch-unavailable', 'watch-failed', 'notice-ready', 'notice-unconfirmed', 'candidates-blocked']);
  assert.ok(!result.waitingFor.includes('empty'));
  assert.ok(result.nextCheckAt !== null && result.nextCheckAt >= NOW);
});

test('occupied resources block only conflicting work and active stages remain waiting', () => {
  const busy = snapshot({ work: {
    capacity: { design: 1, implement: 2, 'full-check': 1, review: 1, land: 1 },
    candidates: [candidate('blocked', { resources: ['shared'] }), candidate('free')],
    ledger: [ledger('active', 'running', { resources: ['shared'] }), ledger('pr', 'waiting-pr', { stage: 'review' })], queued: [],
  } });
  const result = planNextRound(busy);
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.work.first, { id: 'free', stage: 'implement' });
  assert.deepEqual(result.work.ready.map((row) => row.reason), ['resource-busy', 'ready']);
  assert.deepEqual(result.waitingFor, ['work-ready', 'running', 'waiting-pr', 'candidates-blocked']);
  const occupied = snapshot({ work: { ...busy.work, candidates: [] } });
  assert.equal(planNextRound(occupied).status, 'waiting');
});

test('due watches inspect; zero capacity backs off without erasing overdue entries', () => {
  const watched = target(5);
  const old = entry(5, NOW - 500, 'waiting');
  const dueInput = snapshot({ watch: { previous: { entries: [old], settled: [] }, targets: [watched], reads: [] } });
  const due = planNextRound(dueInput);
  assert.equal(due.status, 'inspect');
  assert.deepEqual(due.watch.due, [old]);
  assert.equal(due.nextCheckAt, NOW);
  assert.deepEqual(due.waitingFor, ['watch-due', 'watch-pending']);
  const capped = planNextRound({ ...dueInput, watchLimit: 0 });
  assert.equal(capped.status, 'waiting');
  assert.deepEqual(capped.watch.due, []);
  assert.deepEqual(capped.watch.snapshot.entries, [old]);
  assert.equal(capped.nextCheckAt, NOW + INTERVAL);
  assert.deepEqual(capped.waitingFor, ['watch-pending', 'watch-capacity']);
  const future = planNextRound(snapshot({ watch: {
    previous: { entries: [entry(5, NOW + INTERVAL * 3)], settled: [] }, targets: [watched], reads: [],
  } }));
  assert.equal(future.nextCheckAt, NOW + INTERVAL * 3);
});

test('read failures retry; a later changed head becomes due', () => {
  const previous = entry(8, NOW + INTERVAL, 'read-failed');
  const retry = planNextRound(snapshot({ watch: { previous: { entries: [previous], settled: [] }, targets: [target(8)], reads: [] } }));
  assert.equal(retry.status, 'retry');
  assert.ok(retry.waitingFor.includes('watch-failed'));
  const changed = planNextRound(snapshot({ watch: {
    previous: { entries: [entry(8)], settled: [] }, targets: [target(8, 'b'.repeat(40)), target(9)], reads: [],
  } }));
  assert.equal(changed.status, 'inspect');
  assert.deepEqual(changed.watch.due.map((row) => row.reason), ['changed', 'new']);
});

test('notice delivery is not duplicated across one hundred unconfirmed JSON rounds', () => {
  const observed = [notice('job')];
  const original = snapshot({ notices: { observed, delivered: [] } });
  let input = original;
  const before = JSON.stringify(original);
  const first = planNextRound(input);
  assert.deepEqual(first.notices.notify, observed);
  assert.equal(JSON.stringify(original), before);
  for (let index = 1; index < 100; index += 1) {
    input = { ...input, revision: index, notices: { observed, delivered: first.notices.delivered } };
    const result = planNextRound(JSON.parse(JSON.stringify(input)) as unknown);
    assert.deepEqual(result.notices.notify, []);
    assert.equal(result.status, 'blocked');
    assert.ok(result.waitingFor.includes('notice-unconfirmed'));
    assert.ok(!result.waitingFor.includes('empty'));
  }
  assert.equal(JSON.stringify(snapshot({ notices: { observed, delivered: [] } })), before);
});

test('acknowledged notices settle and overflowing decoded time is rejected', () => {
  const state = notice('job');
  assert.equal(planNextRound(snapshot({ notices: { observed: [state], delivered: [] } })).status, 'inspect');
  const acknowledged = snapshot({ notices: { observed: [state], delivered: [{ ...state, receipt: 'acknowledged' }] } });
  assert.equal(planNextRound(acknowledged).status, 'needs-work');
  const overflow = snapshot({ now: Number.MAX_SAFE_INTEGER });
  assert.throws(() => planNextRound(overflow), /now/);
});
