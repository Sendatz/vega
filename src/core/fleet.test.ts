import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { FleetItem, VerdictRecord } from '../types.js';
import { ensureDir, resolveCachePaths, resolveCacheRoot } from './cache.js';
import {
  applyFleetObservations, auditFleetLiveness, computeFleetMetrics, defaultFleetStorePath, formatParallelTasksSummaryMarkdown, loadFleetStore,
  saveFleetStore, transitionFleetStage, upsertFleetItem, type FleetStore,
} from './fleet.js';
import { acquireLock, releaseLock } from './lock.js';

const startedAt = '2026-01-01T00:00:00.000Z';

function item(id: string, fields: Partial<FleetItem> = {}): FleetItem {
  return {
    id, title: `Work on ${id}`, branch: `work/${id}`, ownerId: id, stage: 'build',
    startedAt, stuckAfterMs: 60_000, attempts: 1, rebasedCount: 0, ...fields,
  };
}

function fleet(...items: FleetItem[]): FleetStore {
  return { version: 1, repoRoot: '/repo', updatedAt: startedAt, items };
}

function verdict(prRef: string, fields: Partial<VerdictRecord> = {}): VerdictRecord {
  return {
    prRef, headSha: 'head', baseSha: 'base', patchId: 'patch', ownerId: 'owner', verifierId: 'verifier',
    decision: 'pass', summary: 'Independently verified', liveEvidence: ['test passed'], gateSummary: 'All checks passed',
    gateLoosening: [], recordedAt: startedAt, ...fields,
  };
}

test('fleet snapshots round-trip under the evidence cache and respect a live writer lock', async (t) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const directory = await mkdtemp(join(cacheRoot, 'fleet-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = resolveCachePaths('node-ts', 'fleet-test', { SVEGA_CACHE_DIR: directory });
  const path = defaultFleetStorePath(paths);
  assert.equal(path, join(paths.evidenceDir, 'fleet.json'));

  const repoRoot = join(directory, 'repo');
  const empty = await loadFleetStore(path, repoRoot);
  assert.deepEqual(empty, { version: 1, repoRoot, updatedAt: empty.updatedAt, items: [] });
  assert.ok(Number.isFinite(Date.parse(empty.updatedAt)));
  await saveFleetStore(path, empty);

  const next = { ...empty, lastTickHash: 'tick-one' };
  const lock = await acquireLock(paths.evidenceDir, 'fleet.json');
  try {
    await assert.rejects(saveFleetStore(path, next), /held by PID/);
    assert.deepEqual(await loadFleetStore(path, repoRoot), empty);
  } finally {
    await releaseLock(lock);
  }

  await saveFleetStore(path, next);
  await saveFleetStore(path, next);
  assert.deepEqual(await loadFleetStore(path, repoRoot), next);
  assert.deepEqual(await readdir(paths.evidenceDir), ['fleet.json']);
  await assert.rejects(loadFleetStore(path, join(directory, 'other-repo')), /repository/);
});

test('upsert inserts or replaces exactly one item and leaves replayed updates untouched', () => {
  const current = fleet(item('one'));
  const two = item('two');
  const inserted = upsertFleetItem(current, two);
  assert.deepEqual(inserted.items.map(({ id }) => id), ['one', 'two']);
  assert.deepEqual(current.items.map(({ id }) => id), ['one']);

  const verified = { ...two, stage: 'verify' } satisfies FleetItem;
  const updated = upsertFleetItem(inserted, verified);
  assert.deepEqual(updated.items, [item('one'), verified]);
  assert.equal(upsertFleetItem(updated, { ...verified }), updated);
});

test('upsert requires a positive PR number and valid timestamp for merged items', () => {
  const store = fleet();
  for (const fields of [
    { mergedAt: startedAt }, { mergedAt: startedAt, prNumber: 0 }, { prNumber: 42 }, { prNumber: 42, mergedAt: 'invalid' },
  ]) {
    const merged = item('one', { stage: 'merged', ...fields });
    assert.throws(() => upsertFleetItem(store, merged), /Invalid fleet item/);
  }
  const merged = item('one', { stage: 'merged', prNumber: 42, mergedAt: startedAt });
  assert.deepEqual(upsertFleetItem(store, merged).items, [merged]);
});

test('parking a fleet item requires a reason and reopening clears the old stop', () => {
  const current = fleet(item('one'));
  assert.throws(() => transitionFleetStage(current, 'one', { stage: 'stopped' }), /stop reason/i);
  assert.throws(() => transitionFleetStage(current, 'missing', { stage: 'build' }), /missing/i);

  const parked = transitionFleetStage(current, 'one', { stage: 'stopped', stopReason: 'operator-hold' });
  assert.deepEqual(parked.items, [item('one', { stage: 'stopped', stopReason: 'operator-hold' })]);
  assert.equal(transitionFleetStage(parked, 'one', { stage: 'stopped' }), parked);

  const reopened = transitionFleetStage(parked, 'one', { stage: 'build', attempts: 2 });
  assert.deepEqual(reopened.items, [item('one', { attempts: 2 })]);
  assert.throws(() => transitionFleetStage(reopened, 'one', { stage: 'stopped' }), /stop reason/i);
});

test('repro can advance to build with evidence or an explicit non-bug flag', () => {
  const current = fleet(item('one', { stage: 'repro' }));
  assert.throws(() => transitionFleetStage(current, 'one', { stage: 'build' }), /repro evidence/i);

  const evidence = 'npm test: reproduced the duplicate request';
  const built = transitionFleetStage(current, 'one', { stage: 'build', reproEvidence: evidence });
  assert.deepEqual(built.items, [item('one', { reproEvidence: evidence })]);
  const recorded = fleet(item('one', { stage: 'repro', reproEvidence: evidence }));
  assert.deepEqual(transitionFleetStage(recorded, 'one', { stage: 'build' }).items, built.items);

  const nonBug = transitionFleetStage(current, 'one', { stage: 'build', nonBugWork: true });
  assert.deepEqual(nonBug.items, [item('one')]);
});

test('only verified fleet stages can merge with a positive PR number', () => {
  for (const stage of ['triage', 'repro', 'build', 'stopped', 'failed'] satisfies FleetItem['stage'][]) {
    const store = fleet(item('one', { stage }));
    assert.throws(() => transitionFleetStage(store, 'one', { stage: 'merged', prNumber: 42 }), /cannot merge/i);
  }
  const verified = fleet(item('one', { stage: 'verify' }));
  for (const update of [{}, { prNumber: 0 }, { prNumber: 4.2 }]) {
    assert.throws(() => transitionFleetStage(verified, 'one', { stage: 'merged', ...update }), /positive PR number/i);
  }
  const merged = transitionFleetStage(verified, 'one', { stage: 'merged', prNumber: 42 }, startedAt);
  assert.partialDeepStrictEqual(merged.items[0], { stage: 'merged', mergedAt: startedAt });
  assert.equal(transitionFleetStage(merged, 'one', { stage: 'merged', reverted: true }).items[0]?.reverted, true);
  const landing = fleet(item('one', { stage: 'land', prNumber: 43 }));
  assert.equal(transitionFleetStage(landing, 'one', { stage: 'merged' }).items[0]?.prNumber, 43);
});

test('a fleet stage update can replace the owner and model', () => {
  const store = fleet(item('one', { ownerModel: 'original-model' }));
  const replaced = transitionFleetStage(store, 'one', {
    stage: 'build', ownerId: 'replacement', ownerModel: 'replacement-model',
  });
  assert.partialDeepStrictEqual(replaced.items[0], { ownerId: 'replacement', ownerModel: 'replacement-model' });
});

test('stage transitions record a late push without refreshing its timestamp on replay', (t) => {
  const nowMs = Date.parse(startedAt) + 60_001;
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const store = fleet(item('one'));
  const update = { stage: 'verify', lastPushedSha: 'fresh' } satisfies Parameters<typeof transitionFleetStage>[2];
  const pushed = transitionFleetStage(store, 'one', update);
  assert.equal(pushed.items[0]?.lastPushedAt, new Date(nowMs).toISOString());
  const audit = auditFleetLiveness({ store: pushed, nowMs: nowMs + 1, observations: {} });
  assert.partialDeepStrictEqual(audit.items[0], { health: 'healthy', shouldReplace: false });

  t.mock.timers.setTime(nowMs + 60_001);
  const replayed = transitionFleetStage(pushed, 'one', update);
  assert.equal(replayed, pushed);
  assert.deepEqual(auditFleetLiveness({ store: replayed, nowMs: Date.now(), observations: {} }).replaceIds, ['one']);
});

test('liveness replaces stalled workers and respects fresh activity, human waits, and terminal stages', () => {
  const nowMs = Date.parse(startedAt) + 60_001;
  const recentTrail = new Date(nowMs - 1).toISOString();
  const store = fleet(
    item('stalled', { firstObservedAt: startedAt }),
    item('waiting'),
    item('pushed', { lastPushedSha: 'old-sha' }),
    item('observed-trail', { lastTrailAt: startedAt }),
    item('recorded-trail', { lastTrailAt: recentTrail }),
    item('error', { lastTrailAt: recentTrail }),
    item('merged', { stage: 'merged' }),
    item('stopped', { stage: 'stopped', stopReason: 'not-reproduced' }),
    item('failed', { stage: 'failed' }),
  );
  const audit = auditFleetLiveness({
    store, nowMs, observations: {
      waiting: { waitingOnHuman: true, error: 'paused' },
      pushed: { pushedSha: 'new-sha' },
      'observed-trail': { trailAt: recentTrail },
      'recorded-trail': { trailAt: startedAt },
      error: { error: 'runner exited', pushedSha: 'new-sha' },
      merged: { error: 'old error', waitingOnHuman: true },
    },
  });

  assert.deepEqual(audit.items.map(({ id, health, shouldReplace }) => [id, health, shouldReplace]), [
    ['stalled', 'stuck', true], ['waiting', 'waiting', false], ['pushed', 'healthy', false],
    ['observed-trail', 'healthy', false], ['recorded-trail', 'healthy', false], ['error', 'stuck', true],
    ['merged', 'terminal', false], ['stopped', 'terminal', false], ['failed', 'terminal', false],
  ]);
  assert.deepEqual(audit.replaceIds, ['stalled', 'error']);
  assert.deepEqual(audit.waitingIds, ['waiting']);
});

test('a late first audit gives a worker without activity one full observation window', () => {
  const nowMs = Date.parse(startedAt) + 60_001;
  const store = fleet(item('one'));
  const first = auditFleetLiveness({ store, nowMs, observations: {} });
  assert.partialDeepStrictEqual(first.items[0], {
    health: 'healthy', reason: 'First audit recorded; monitoring activity', shouldReplace: false,
  });

  const persisted = applyFleetObservations(store, {}, nowMs, first.stateHash);
  assert.equal(persisted.items[0]?.firstObservedAt, first.auditedAt);
  const audit = (elapsed: number) => auditFleetLiveness({
    store: persisted, nowMs: nowMs + elapsed, observations: { one: { ciState: 'pending' } },
  });
  assert.deepEqual(audit(1_000).replaceIds, []);
  assert.deepEqual(audit(60_000).replaceIds, []);
  assert.deepEqual(audit(60_001).replaceIds, ['one']);
});

test('a fresh late push keeps the worker healthy through its next activity window', () => {
  const nowMs = Date.parse(startedAt) + 60_001;
  const store = fleet(item('one', { lastPushedSha: 'previous' }));
  const observations = { one: { pushedSha: 'fresh' } };
  const first = auditFleetLiveness({ store, nowMs, observations });
  assert.equal(first.items[0]?.reason, 'New pushed commit');
  const persisted = applyFleetObservations(store, observations, nowMs, first.stateHash);
  assert.deepEqual(persisted.items, [
    item('one', { lastPushedSha: 'fresh', lastPushedAt: first.auditedAt, firstObservedAt: first.auditedAt }),
  ]);
  const audit = (elapsed: number) => auditFleetLiveness({ store: persisted, nowMs: nowMs + elapsed, observations });
  assert.equal(audit(1).items[0]?.health, 'healthy');
  assert.equal(applyFleetObservations(persisted, observations, nowMs + 1, audit(1).stateHash), persisted);
  assert.equal(audit(60_000).items[0]?.health, 'healthy');
  assert.deepEqual(audit(60_001).replaceIds, ['one']);
});

test('adding a worker after an earlier fleet tick grants its own first audit', () => {
  const nowMs = Date.parse(startedAt) + 1;
  const store = fleet(item('existing'));
  const first = auditFleetLiveness({ store, nowMs, observations: {} });
  const persisted = applyFleetObservations(store, {}, nowMs, first.stateHash);
  const next = upsertFleetItem(persisted, item('new'));
  const second = auditFleetLiveness({ store: next, nowMs: nowMs + 60_001, observations: {} });
  assert.deepEqual(second.replaceIds, ['existing']);
});

test('tick hash ignores time, prose, and item order but records actual side effects', () => {
  const nowMs = Date.parse(startedAt) + 1;
  const store = fleet(item('task', { lastPushedSha: 'old-sha' }), item('error'));
  const observations = { task: { ciState: 'pending' }, error: { error: 'runner exited' } } satisfies
    Parameters<typeof auditFleetLiveness>[0]['observations'];
  const first = auditFleetLiveness({ store, nowMs, observations });
  assert.equal(first.changedSinceLastTick, true);

  const previous = { ...store, lastTickHash: first.stateHash, items: store.items.toReversed() };
  const quiet = (nextObservations = observations) => auditFleetLiveness({
    store: previous, nowMs: nowMs + 1, observations: nextObservations,
  });
  assert.equal(quiet().changedSinceLastTick, false);
  assert.equal(quiet({ ...observations, error: { error: 'new description' } }).changedSinceLastTick, false);

  for (const task of [
    { ciState: 'pass' }, { pushedSha: 'new-sha', ciState: 'pending' },
    { trailAt: new Date(nowMs + 1).toISOString(), ciState: 'pending' }, { waitingOnHuman: true, ciState: 'pending' },
  ] satisfies NonNullable<Parameters<typeof auditFleetLiveness>[0]['observations'][string]>[]) {
    const next = auditFleetLiveness({ store: previous, nowMs: nowMs + 1, observations: { ...observations, task } });
    assert.equal(next.changedSinceLastTick, true);
    assert.notEqual(next.stateHash, first.stateHash);
  }
});

test('fleet metrics use merged PRs for revert and cost rates and all items for first-pass yield', () => {
  const metrics = computeFleetMetrics([
    item('cheap-one-pass', { stage: 'merged', ownerModel: 'cheap', estimatedCostUsd: 1, durationMs: 100 }),
    item('cheap-retried', { stage: 'merged', ownerModel: 'cheap', attempts: 2, reverted: true, estimatedCostUsd: 2 }),
    item('cheap-failed', { stage: 'failed', ownerModel: 'cheap', estimatedCostUsd: 1, durationMs: 300 }),
    item('frontier-verified', { stage: 'land', ownerModel: 'frontier', estimatedCostUsd: 5, durationMs: 200 }),
    item('frontier-pending', { stage: 'verify', ownerModel: 'frontier', estimatedCostUsd: 3 }),
  ]);

  assert.deepEqual(metrics, {
    totalItems: 5, mergedCount: 2, revertedCount: 1, revertRate: 0.5,
    firstPassCount: 2, firstPassYield: 0.4, totalEstimatedCostUsd: 12, avgCostPerMergedUsd: 6, avgDurationMs: 200,
    measuredCostItems: 5, measuredVerdictCount: 0, measuredDurationItems: 3,
    byModel: {
      cheap: { runs: 3, passes: 2, firstPassCount: 1, firstPassRate: 1 / 3, totalCostUsd: 4, hasMeasuredCost: true },
      frontier: { runs: 2, passes: 1, firstPassCount: 1, firstPassRate: 0.5, totalCostUsd: 8, hasMeasuredCost: true },
    },
  });
  assert.deepEqual(computeFleetMetrics([]), {
    totalItems: 0, mergedCount: 0, revertedCount: 0, revertRate: 0,
    firstPassCount: 0, firstPassYield: 0, totalEstimatedCostUsd: 0, avgCostPerMergedUsd: 0, avgDurationMs: 0, byModel: {},
    measuredCostItems: 0, measuredVerdictCount: 0, measuredDurationItems: 0,
  });
});

test('fleet owner history keeps the prior model spend and treats same-attempt costs as totals', () => {
  const initial = fleet(item('one', { ownerModel: 'original-model', estimatedCostUsd: 2, durationMs: 100 }));
  const updated = transitionFleetStage(initial, 'one', { stage: 'build', estimatedCostUsd: 3 });
  assert.equal(transitionFleetStage(updated, 'one', { stage: 'build', estimatedCostUsd: 3 }), updated);
  const replaced = transitionFleetStage(updated, 'one', {
    stage: 'build', attempts: 2, ownerId: 'second-owner', ownerModel: 'replacement-model',
  });
  assert.equal(computeFleetMetrics(replaced.items).totalEstimatedCostUsd, 3);
  const complete = transitionFleetStage(replaced, 'one', { stage: 'land', estimatedCostUsd: 5, durationMs: 200 });
  assert.partialDeepStrictEqual(complete.items[0]?.costHistory, [
    { role: 'owner', model: 'original-model', estimatedCostUsd: 3, durationMs: 100, attempts: 1 },
    { role: 'owner', model: 'replacement-model', durationMs: 0, attempts: 2 },
    { role: 'owner', model: 'replacement-model', estimatedCostUsd: 5, durationMs: 200, attempts: 2 },
  ]);
  assert.partialDeepStrictEqual(computeFleetMetrics(complete.items), {
    totalEstimatedCostUsd: 8,
    byModel: {
      'original-model': { runs: 1, passes: 0, totalCostUsd: 3 },
      'replacement-model': { runs: 1, passes: 1, totalCostUsd: 5 },
    },
  });
});

test('same-attempt cost revisions are retained while metrics count the latest totals', () => {
  const store = fleet(item('one', { ownerModel: 'owner-model' }));
  const revisedAt = new Date(Date.parse(startedAt) + 1).toISOString();
  const first = transitionFleetStage(store, 'one', { stage: 'build', estimatedCostUsd: 2 }, startedAt);
  const revised = transitionFleetStage(first, 'one', { stage: 'land', estimatedCostUsd: 5 }, revisedAt);
  assert.equal(revised.items[0]?.costHistory?.length, 2);
  const runId = 'owner-attempt-1-one-owner-model';
  const firstRevision = { role: 'owner', runId, estimatedCostUsd: 2, recordedAt: startedAt };
  assert.partialDeepStrictEqual(first.items[0]?.costHistory, [firstRevision]);
  assert.partialDeepStrictEqual(revised.items[0]?.costHistory, [
    firstRevision, { role: 'owner', runId, estimatedCostUsd: 5, recordedAt: revisedAt },
  ]);
  assert.partialDeepStrictEqual(computeFleetMetrics(revised.items), {
    totalEstimatedCostUsd: 5,
    byModel: { 'owner-model': { runs: 1, passes: 1, firstPassCount: 1, totalCostUsd: 5 } },
  });
});

test('revising a legacy owner cost keeps the unkeyed history and counts the updated total', () => {
  const previous = { role: 'owner', attempts: 1, durationMs: 100, estimatedCostUsd: 2, recordedAt: startedAt } as const;
  const store = fleet(item('one', { estimatedCostUsd: 2, durationMs: 100, costHistory: [previous] }));
  const revised = transitionFleetStage(store, 'one', { stage: 'land', estimatedCostUsd: 5 });
  assert.deepEqual(revised.items[0]?.costHistory?.[0], previous);
  assert.equal(computeFleetMetrics(revised.items).totalEstimatedCostUsd, 5);
});

test('measured verifier runs contribute cost and model yield once even when carried to a new head', () => {
  const passed = verdict('repo#1', {
    decision: 'pass-notes', metrics: { durationMs: 200, attempts: 1, model: 'frontier', estimatedCostUsd: 4 },
  });
  const metrics = computeFleetMetrics([
    item('owner', { stage: 'merged', ownerModel: 'cheap', estimatedCostUsd: 1, durationMs: 100 }),
  ], [
    passed,
    { ...passed, headSha: 'rebased' },
    verdict('repo#2', { decision: 'fail', metrics: { durationMs: 300, attempts: 1, model: 'frontier', estimatedCostUsd: 2 } }),
    verdict('repo#3'),
  ]);
  assert.equal(metrics.totalEstimatedCostUsd, 7);
  assert.equal(metrics.avgCostPerMergedUsd, 7);
  assert.equal(metrics.avgDurationMs, 100);
  assert.equal(metrics.firstPassCount, 1);
  assert.equal(metrics.firstPassYield, 1);
  assert.deepEqual(metrics.byModel.frontier, {
    runs: 2, passes: 1, firstPassCount: 1, firstPassRate: 0.5, totalCostUsd: 6, hasMeasuredCost: true,
  });
});

test('fleet metrics count historical runs of both verifier models once across overlapping verdicts', () => {
  const first = {
    model: 'first-verifier', durationMs: 100, attempts: 1, estimatedCostUsd: 2, decision: 'fail', runId: 'first-run',
  } as const;
  const second = {
    model: 'second-verifier', durationMs: 200, attempts: 2, estimatedCostUsd: 4, decision: 'pass', recordedAt: startedAt,
  } as const;
  const initial = verdict('repo#1', { decision: 'fail', runId: first.runId, metrics: first });
  const reviewed = verdict('repo#1', { metrics: second, attemptsHistory: [first, second] });
  const metrics = computeFleetMetrics([], [initial, reviewed, { ...reviewed, headSha: 'rebased' }]);
  assert.equal(metrics.totalEstimatedCostUsd, 6);
  assert.partialDeepStrictEqual(metrics.byModel, {
    'first-verifier': { runs: 1, passes: 0, totalCostUsd: 2 },
    'second-verifier': { runs: 1, passes: 1, totalCostUsd: 4 },
  });
});

test('verifier run IDs deduplicate within a PR and count separately across PRs', () => {
  const first = { model: 'verifier', durationMs: 100, attempts: 1, estimatedCostUsd: 2, runId: 'run-1' };
  const second = { ...first, estimatedCostUsd: 4 };
  const metrics = computeFleetMetrics([], [
    verdict('repo#10', { metrics: first }),
    verdict('repo#11', { attemptsHistory: [second], metrics: second }),
    verdict('repo#10', { headSha: 'rebased', attemptsHistory: [first] }),
  ]);
  assert.equal(metrics.totalEstimatedCostUsd, 6);
  assert.partialDeepStrictEqual(metrics.byModel, { verifier: { runs: 2, totalCostUsd: 6 } });
});

test('an upgraded mission import supersedes the legacy charge even when the PR and run ID changed', () => {
  const liveEvidence = ['mission:original-run/proof', `tree:${'a'.repeat(40)}`, 'gate:check'];
  const legacy = verdict('repo#77', {
    liveEvidence, runId: 'old-review', metrics: { durationMs: 100, attempts: 1, estimatedCostUsd: 1.5 },
  });
  const replay = verdict('repo#78', {
    liveEvidence, runId: 'mission:original-run:proof', recordedAt: '2026-12-06T00:00:00Z',
    metrics: { durationMs: 100, attempts: 1, estimatedCostUsd: 2.5 },
  });
  for (const verdicts of [[legacy, replay], [replay, legacy]]) {
    assert.partialDeepStrictEqual(computeFleetMetrics([], verdicts), { totalEstimatedCostUsd: 2.5, measuredVerdictCount: 1 });
  }
});

test('same-model owner replacement keeps both owners costs distinct at the same attempt count', () => {
  let store = fleet(item('pr-same-model', {
    ownerId: 'alice', ownerModel: 'shared-model', stage: 'build', estimatedCostUsd: 2, durationMs: 100, attempts: 1,
  }));
  store = transitionFleetStage(store, 'pr-same-model', {
    stage: 'build', ownerId: 'bob', ownerModel: 'shared-model', estimatedCostUsd: 4, durationMs: 200, attempts: 1,
  });
  const metrics = computeFleetMetrics(store.items);
  assert.equal(metrics.totalEstimatedCostUsd, 6);
  assert.partialDeepStrictEqual(metrics.byModel, { 'shared-model': { runs: 2, totalCostUsd: 6 } });
});

test('the operator brief marks cost unmeasured when neither items nor verdicts record cost', () => {
  const store = fleet(item('candidate', { stage: 'merged' }));
  const audit = auditFleetLiveness({ store, nowMs: Date.parse(startedAt), observations: {} });
  const verdicts = [verdict('repo#1', { metrics: { durationMs: 50, attempts: 1 } })];
  const metrics = computeFleetMetrics(store.items, verdicts);
  const report = formatParallelTasksSummaryMarkdown({ store, audit, metrics, verdicts });

  assert.match(report, /Cost unmeasured \(0 of 1 items recorded\)/);
  assert.doesNotMatch(report, /\$0\.00/);
});

test('the operator brief marks cost per merged PR unavailable when there are no merges', () => {
  const store = fleet(item('candidate', { estimatedCostUsd: 2.5 }));
  const audit = auditFleetLiveness({ store, nowMs: Date.parse(startedAt), observations: {} });
  const metrics = computeFleetMetrics(store.items);
  const report = formatParallelTasksSummaryMarkdown({ store, audit, metrics });

  assert.equal(metrics.avgCostPerMergedUsd, 0);
  assert.match(report, /Cost per merged PR unavailable \(0 merged\) · \$2\.50 total estimated cost ·/);
  assert.doesNotMatch(report, /\$0\.00 per merged PR/);
});

test('the operator brief marks duration unmeasured when no item records it', () => {
  const store = fleet(item('candidate'));
  const audit = auditFleetLiveness({ store, nowMs: Date.parse(startedAt), observations: {} });
  const report = formatParallelTasksSummaryMarkdown({ store, audit, metrics: computeFleetMetrics(store.items) });

  assert.match(report, /duration unmeasured/);
  assert.doesNotMatch(report, /0 ms average duration/);
});

test('model yield distinguishes an explicit zero cost from missing measurements', () => {
  const store = fleet(item('candidate', { ownerModel: 'builder' }));
  const audit = auditFleetLiveness({ store, nowMs: Date.parse(startedAt), observations: {} });
  const verdicts = [verdict('repo#1', { metrics: { model: 'reviewer', durationMs: 0, attempts: 1, estimatedCostUsd: 0 } })];
  const metrics = computeFleetMetrics(store.items, verdicts);
  const report = formatParallelTasksSummaryMarkdown({ store, audit, metrics, verdicts });

  assert.match(report, /\| builder \| .* \| unmeasured \|/);
  assert.match(report, /\| reviewer \| .* \| \$0\.00 \|/);
  assert.match(report, /Cost per merged PR unavailable \(0 merged\) · \$0\.00 total estimated cost/);
  assert.match(report, /total estimated cost \(partial: 0 of 1 items measured\)/);
});

test('the operator brief shows KPI denominators, model yield, and each actionable item', () => {
  const store = fleet(
    item('shipped', { stage: 'merged', reverted: true, ownerModel: 'cheap', estimatedCostUsd: 1, durationMs: 700 }),
    item('retried', { stage: 'merged', attempts: 2, ownerModel: 'cheap', estimatedCostUsd: 3, durationMs: 300 }),
    item('retry', { title: 'Repair CI', prNumber: 42, firstObservedAt: startedAt }),
    item('hold', { title: 'Choose rollout window', stage: 'land' }),
    item('parked', { title: 'Investigate flaky result', stage: 'stopped', stopReason: 'not-reproduced' }),
  );
  const audit = auditFleetLiveness({
    store, nowMs: Date.parse(startedAt) + 60_001, observations: { hold: { waitingOnHuman: true } },
  });
  const verdicts = [
    verdict('repo#1', { metrics: { durationMs: 50, attempts: 1, model: 'frontier|review', estimatedCostUsd: 6 } }),
  ];
  const report = formatParallelTasksSummaryMarkdown({ store, audit, metrics: computeFleetMetrics(store.items, verdicts), verdicts });

  assert.match(report, /2 merged of 5 items/);
  assert.match(report, /Revert rate 50\.0% \(1 of 2 merged\)/);
  assert.match(report, /First-pass yield 40\.0% \(2 of 5 items\)/);
  assert.match(report, /\$5\.00 per merged PR/);
  assert.match(report, /\$10\.00 total estimated cost \(partial: 2 of 5 items measured\)/);
  assert.match(report, /500 ms average duration/);
  assert.ok(report.includes('| cheap | 2 | 2 | 1 | 50.0% | $4.00 |'));
  assert.ok(report.includes('| frontier\\|review | 1 | 1 | 1 | 100.0% | $6.00 |'));
  assert.match(report, /## Replace stalled workers\n\n- .*retry.*Repair CI.*PR #42/);
  assert.match(report, /## Waiting for an operator decision\n\n- .*hold.*Choose rollout window/);
  assert.match(report, /## Parked by stop-the-line\n\n- .*parked.*Investigate flaky result.*not-reproduced/);
  assert.match(report, /Live verification verdicts 1 passed, 0 failed/);
});
