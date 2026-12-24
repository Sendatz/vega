import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentTarget } from './agent-router.js';
import { recommendTargetForTask, summarizeActualModels, summarizeModelEconomics, type ModelRunSample } from './routing-economics.js';

function sample(runId: string, targetId: string, overrides: Partial<ModelRunSample> = {}): ModelRunSample {
  return { runId, targetId, passed: true, timestamp: '2026-01-01T00:00:00Z', ...overrides };
}

function runs(targetId: string, passed: number, failed: number, costUsd = 1): ModelRunSample[] {
  return Array.from({ length: passed + failed }, (_, index) =>
    sample(`${targetId}-${index}`, targetId, { passed: index < passed, costUsd }));
}

const low: AgentTarget = { id: 'low', harness: 'claude', costTier: 'low' };
const medium: AgentTarget = { id: 'medium', harness: 'codex' };
const high: AgentTarget = { id: 'high', harness: 'claude', costTier: 'high' };
const targets = [high, medium, low];

function recommend(samples: readonly ModelRunSample[], candidates: readonly AgentTarget[] = targets) {
  const result = recommendTargetForTask({ targets: candidates, economics: summarizeModelEconomics(samples) });
  return [result.target.id, result.reason];
}

test('summarizeModelEconomics deduplicates by runId independently of input order', () => {
  const samples = [
    sample('newer-wins', 'a', { passed: false }),
    sample('newer-wins', 'b', { timestamp: '2026-01-02T00:00:00Z', costUsd: 2 }),
    sample('same-instant', 'a', { timestamp: '2026-01-01T00:00:00Z' }),
    sample('same-instant', 'b', { timestamp: '2026-01-01T01:00:00+01:00', costUsd: 3 }),
    sample('full-tie', 'b', { costUsd: 4 }),
    sample('full-tie', 'a', { costUsd: 5 }),
    sample('only-differs-in-outcome', 'c', { passed: true }),
    sample('only-differs-in-outcome', 'c', { passed: false }),
  ];

  const forward = summarizeModelEconomics(samples);

  assert.deepEqual(summarizeModelEconomics([...samples].reverse()), forward);
  assert.deepEqual(
    forward.map(({ targetId, totalRuns, passedRuns, totalCostUsd }) => [targetId, totalRuns, passedRuns, totalCostUsd]),
    [['a', 1, 1, 5], ['b', 2, 2, 5], ['c', 1, 0, null]],
  );
});

test('summarizeModelEconomics aggregates pass rate and ignores unusable costs', () => {
  const [summary] = summarizeModelEconomics([
    sample('1', 'a', { costUsd: 3 }),
    sample('2', 'a', { passed: false, costUsd: -1 }),
    sample('3', 'a', { costUsd: Number.POSITIVE_INFINITY }),
    sample('4', 'a', { costUsd: Number.NaN }),
  ]);

  assert.deepEqual(summary, {
    targetId: 'a',
    totalRuns: 4,
    passedRuns: 3,
    failedRuns: 1,
    passRate: 0.75,
    escalationCount: 0,
    costSampleCount: 1,
    totalCostUsd: null,
    averageCostUsd: 3,
  });
});

test('summarizeModelEconomics attributes escalations to the target escalated away from', () => {
  const summaries = summarizeModelEconomics([
    sample('1', 'small'),
    sample('2', 'large', { escalatedFromTargetId: 'small' }),
    sample('3', 'large', { escalatedFromTargetId: 'small' }),
    sample('3', 'large', { escalatedFromTargetId: 'small' }),
    sample('4', 'large', { escalatedFromTargetId: 'absent' }),
  ]);

  assert.deepEqual(
    summaries.map(({ targetId, totalRuns, escalationCount, passRate }) => [targetId, totalRuns, escalationCount, passRate]),
    [['absent', 0, 1, 0], ['large', 3, 0, 1], ['small', 1, 2, 1]],
  );
});

test('recommendTargetForTask picks the lowest qualified cost tier', () => {
  const samples = [...runs('low', 4, 1, 9), ...runs('medium', 5, 0, 1), ...runs('high', 5, 0, 1)];

  assert.deepEqual(recommend(samples), ['low', 'lowest-cost-qualified']);
});

test('recommendTargetForTask breaks tier ties by average cost, then input order', () => {
  const first: AgentTarget = { id: 'first', harness: 'claude' };
  const second: AgentTarget = { id: 'second', harness: 'codex' };

  assert.deepEqual(
    recommend([...runs('first', 3, 0, 2), ...runs('second', 3, 0, 1)], [first, second]),
    ['second', 'lowest-cost-qualified'],
  );
  assert.deepEqual(
    recommend([...runs('first', 3, 0), ...runs('second', 3, 0)], [second, first]),
    ['second', 'lowest-cost-qualified'],
  );
});

test('recommendTargetForTask demotes a low pass rate to medium, then high', () => {
  const weakLow = runs('low', 1, 4);

  assert.deepEqual(
    recommend([...weakLow, ...runs('medium', 4, 1), ...runs('high', 5, 0)]),
    ['medium', 'lowest-cost-qualified'],
  );
  assert.deepEqual(
    recommend([...weakLow, ...runs('medium', 2, 3), ...runs('high', 5, 0)]),
    ['high', 'lowest-cost-qualified'],
  );
});

test('recommendTargetForTask falls back to the cheapest target when samples are insufficient', () => {
  assert.deepEqual(recommend(runs('high', 2, 0)), ['low', 'fallback-insufficient-samples']);
  assert.deepEqual(
    recommend([...runs('low', 0, 3), ...runs('medium', 0, 3)]),
    ['low', 'fallback-insufficient-samples'],
  );
});

test('recommendTargetForTask falls back to the best pass rate, then cheapest tier, when none qualify', () => {
  assert.deepEqual(
    recommend([...runs('low', 1, 3), ...runs('medium', 1, 3), ...runs('high', 3, 1)]),
    ['high', 'fallback-none-qualified'],
  );
  assert.deepEqual(
    recommend([...runs('low', 1, 3), ...runs('medium', 2, 2), ...runs('high', 2, 2)]),
    ['medium', 'fallback-none-qualified'],
  );
});

test('recommendTargetForTask honors custom thresholds and matches economics only by target id', () => {
  const named: AgentTarget = { id: 'primary', harness: 'claude', model: 'low' };
  const economics = summarizeModelEconomics(runs('low', 1, 1));

  assert.deepEqual(
    recommendTargetForTask({ targets: [named], economics, minSamples: 2, minPassRate: 0.5 }),
    { target: named, reason: 'fallback-insufficient-samples' },
  );
  assert.deepEqual(
    recommendTargetForTask({ targets: [low], economics, minSamples: 2, minPassRate: 0.5 }),
    { target: low, reason: 'lowest-cost-qualified', economics: economics[0] },
  );
});

test('recommendTargetForTask throws on an empty target list', () => {
  assert.throws(() => recommendTargetForTask({ targets: [], economics: [] }), Error);
});

test('summarizeModelEconomics orders same-millisecond timestamps by sub-millisecond digits', () => {
  const samples = [
    sample('1', 'a', { passed: false, timestamp: '2026-01-01T00:00:00.123Z' }),
    sample('1', 'a', { passed: true, timestamp: '2026-01-01T00:00:00.123456Z' }),
  ];

  for (const ordered of [samples, [...samples].reverse()]) {
    assert.equal(summarizeModelEconomics(ordered)[0]?.passedRuns, 1);
  }
});

test('summarizeModelEconomics reads fractional digits from lowercase t and z timestamps', () => {
  const samples = [
    sample('1', 'a', { passed: false, timestamp: '2026-01-01T00:00:00.123Z' }),
    sample('1', 'a', { passed: true, timestamp: '2026-01-01t00:00:00.123456z' }),
  ];

  for (const ordered of [samples, [...samples].reverse()]) {
    assert.equal(summarizeModelEconomics(ordered)[0]?.passedRuns, 1);
  }
});

test('summarizeModelEconomics orders timestamps that differ only in the tenth fractional digit', () => {
  const samples = [
    sample('1', 'a', { passed: false, timestamp: '2026-01-01T01:00:00.1234567890+01:00' }),
    sample('1', 'a', { passed: true, timestamp: '2026-01-01T00:00:00.1234567891Z' }),
  ];

  for (const ordered of [samples, [...samples].reverse()]) {
    assert.equal(summarizeModelEconomics(ordered)[0]?.passedRuns, 1);
  }
});

test('summarizeModelEconomics counts distinct jobs and attempts that share a runId', () => {
  const byJob = summarizeModelEconomics([
    sample('run-1', 'a', { jobId: 'job-1' }),
    sample('run-1', 'a', { jobId: 'job-2' }),
  ]);
  const byAttempt = summarizeModelEconomics([
    sample('run-1', 'a', { jobId: 'job-1', attempt: 1, passed: false }),
    sample('run-1', 'a', { jobId: 'job-1', attempt: 2 }),
  ]);

  assert.equal(byJob[0]?.totalRuns, 2);
  assert.equal(byAttempt[0]?.totalRuns, 2);
  assert.equal(byAttempt[0]?.passedRuns, 1);
});

test('summarizeModelEconomics keeps the latest row for the same runId, jobId and attempt', () => {
  const identity = { jobId: 'job-1', attempt: 1 };
  const [summary] = summarizeModelEconomics([
    sample('run-1', 'a', { ...identity, passed: false }),
    sample('run-1', 'a', { ...identity, timestamp: '2026-01-02T00:00:00Z' }),
  ]);

  assert.equal(summary?.totalRuns, 1);
  assert.equal(summary?.passedRuns, 1);
});

test('summarizeModelEconomics prefers a measured zero cost over a missing one on tied duplicates', () => {
  const samples = [sample('run-1', 'a'), sample('run-1', 'a', { costUsd: 0 })];

  for (const ordered of [samples, [...samples].reverse()]) {
    assert.equal(summarizeModelEconomics(ordered)[0]?.costSampleCount, 1);
  }
});

test('recommendTargetForTask never lets a missing cost undercut a measured one in the same tier', () => {
  const unmeasured: AgentTarget = { id: 'a-unmeasured', harness: 'claude' };
  const measured: AgentTarget = { id: 'b-measured', harness: 'codex' };
  const samples = [
    ...[1, 2, 3].map((index) => sample(`unmeasured-${index}`, unmeasured.id)),
    ...runs(measured.id, 3, 0, 0.02),
  ];

  for (const candidates of [[unmeasured, measured], [measured, unmeasured]]) {
    assert.deepEqual(recommend(samples, candidates), ['b-measured', 'lowest-cost-qualified']);
  }
});

test('recommendTargetForTask ranks unmeasured same-tier targets by pass rate, then id', () => {
  const first: AgentTarget = { id: 'first', harness: 'claude' };
  const second: AgentTarget = { id: 'second', harness: 'codex' };
  const unpriced = (targetId: string, passed: number, failed: number) =>
    Array.from({ length: passed + failed }, (_, index) =>
      sample(`${targetId}-${index}`, targetId, { passed: index < passed }));

  assert.deepEqual(
    recommend([...unpriced('first', 4, 1), ...unpriced('second', 5, 0)], [first, second]),
    ['second', 'lowest-cost-qualified'],
  );
  assert.deepEqual(
    recommend([...unpriced('first', 3, 0), ...unpriced('second', 3, 0)], [second, first]),
    ['first', 'lowest-cost-qualified'],
  );
});

test('summarizeModelEconomics treats omitted and null jobId and attempt as the same run', () => {
  const nulled = { ...sample('run-1', 'a'), jobId: null, attempt: null } as unknown as ModelRunSample;

  assert.equal(summarizeModelEconomics([sample('run-1', 'a'), nulled])[0]?.totalRuns, 1);
});

test('recommendTargetForTask prefers a measured target over an unmeasured one in tied fallbacks', () => {
  const unmeasured: AgentTarget = { id: 'a-unmeasured', harness: 'claude' };
  const measured: AgentTarget = { id: 'b-measured', harness: 'codex' };
  const history = (count: number) => [
    ...Array.from({ length: count }, (_, index) =>
      sample(`unmeasured-${index}`, unmeasured.id, { passed: false })),
    ...runs(measured.id, 0, count, 0.02),
  ];

  for (const candidates of [[unmeasured, measured], [measured, unmeasured]]) {
    assert.deepEqual(recommend(history(1), candidates), ['b-measured', 'fallback-insufficient-samples']);
    assert.deepEqual(recommend(history(3), candidates), ['b-measured', 'fallback-none-qualified']);
  }
});

test('summarizeActualModels reports priced and unpriced runs per actual model, not per target', () => {
  const models = summarizeActualModels([
    sample('1', 'a', { model: 'large', costUsd: 2 }),
    sample('2', 'b', { model: 'large', passed: false }),
    sample('3', 'a', { model: 'small', costUsd: 0 }),
    sample('4', 'a'),
    sample('5', 'a', { model: ' ' }),
  ]);

  assert.deepEqual(models, [
    { model: 'large', totalRuns: 2, passedRuns: 1, failedRuns: 1, pricedRuns: 1, unpricedRuns: 1, pricedCostUsd: 2, totalCostUsd: null },
    { model: 'small', totalRuns: 1, passedRuns: 1, failedRuns: 0, pricedRuns: 1, unpricedRuns: 0, pricedCostUsd: 0, totalCostUsd: 0 },
    { model: null, totalRuns: 2, passedRuns: 2, failedRuns: 0, pricedRuns: 0, unpricedRuns: 2, pricedCostUsd: null, totalCostUsd: null },
  ]);
});

test('recommendTargetForTask does not rank a partially priced target as a measured saving', () => {
  const partial: AgentTarget = { id: 'a-partial', harness: 'claude' };
  const complete: AgentTarget = { id: 'b-complete', harness: 'codex' };
  const samples = [
    sample('partial-1', partial.id, { costUsd: 0.01 }),
    sample('partial-2', partial.id),
    sample('partial-3', partial.id),
    ...runs(complete.id, 3, 0, 5),
  ];

  for (const candidates of [[partial, complete], [complete, partial]]) {
    assert.deepEqual(recommend(samples, candidates), ['b-complete', 'lowest-cost-qualified']);
  }
});

test('summarizeActualModels credits a duplicate without a model to its one named twin in either order', () => {
  const legacy = sample('1', 'a', { costUsd: 2 });
  const named = { ...legacy, model: 'large' };

  for (const samples of [[legacy, named], [named, legacy]]) {
    assert.deepEqual(summarizeActualModels(samples).map(({ model, totalRuns, totalCostUsd }) => [model, totalRuns, totalCostUsd]),
      [['large', 1, 2]]);
  }
});

test('summarizeActualModels does not pick between conflicting models for a duplicate without one', () => {
  const legacy = sample('1', 'a', { costUsd: 2 });

  const models = summarizeActualModels([legacy, { ...legacy, model: 'large' }, { ...legacy, model: 'small' }]);

  assert.deepEqual(models.map(({ model, totalRuns }) => [model, totalRuns]), [[null, 1]]);
});

test('summarizeActualModels does not move a measured cost onto a twin that differs in more than its model', () => {
  const legacy = sample('1', 'a', { costUsd: 2 });
  const unpriced = sample('1', 'a', { model: 'large' });

  for (const samples of [[legacy, unpriced], [unpriced, legacy]]) {
    assert.deepEqual(summarizeActualModels(samples).map(({ model, totalCostUsd }) => [model, totalCostUsd]), [[null, 2]]);
  }
});

test('summarizeActualModels resolves the model from every top precedence duplicate, whatever the order', () => {
  const anonymous = sample('1', 'a', { costUsd: 2 });
  const a = { ...anonymous, model: 'm-a' };
  const b = { ...anonymous, model: 'm-b' };
  const older = { ...anonymous, timestamp: '2025-12-31T00:00:00Z', model: 'stale' };
  const cases: [ModelRunSample[], string | null][] = [
    [[anonymous, a, b], null], [[anonymous, b, a], null], [[a, anonymous, b], null],
    [[a, b, anonymous], null], [[b, anonymous, a], null], [[b, a, anonymous], null],
    [[a, b], null], [[b, a], null],
    [[anonymous, a, a], 'm-a'], [[a, anonymous], 'm-a'],
    [[older, a], 'm-a'], [[a, older, anonymous], 'm-a'],
    [[anonymous, { ...anonymous, model: ' ' }], null],
  ];

  for (const [samples, expected] of cases) {
    assert.deepEqual(summarizeActualModels(samples).map(({ model, totalRuns, totalCostUsd }) => [model, totalRuns, totalCostUsd]),
      [[expected, 1, 2]], JSON.stringify(samples.map((row) => row.model ?? null)));
  }
});

test('summarizeModelEconomics reports unknown prices as null and keeps measured zero', () => {
  const rows = summarizeModelEconomics([
    sample('1', 'unpriced'),
    sample('2', 'zero', { costUsd: 0 }),
    sample('3', 'partial', { costUsd: 2 }),
    sample('4', 'partial'),
    sample('5', 'complete', { costUsd: 1 }),
    sample('6', 'complete', { costUsd: 3, escalatedFromTargetId: 'escalation-only' }),
    sample('6', 'complete', { costUsd: 3, escalatedFromTargetId: 'escalation-only' }),
  ]);

  assert.deepEqual(summarizeModelEconomics([]), []);
  assert.deepEqual(
    rows.map((row) => [row.targetId, row.totalRuns, row.costSampleCount, row.totalCostUsd, row.averageCostUsd]),
    [['complete', 2, 2, 4, 2], ['escalation-only', 0, 0, null, null], ['partial', 2, 1, null, 2],
      ['unpriced', 1, 0, null, null], ['zero', 1, 1, 0, 0]],
  );
  assert.match(JSON.stringify(rows.find(({ targetId }) => targetId === 'unpriced')), /"totalCostUsd":null,"averageCostUsd":null/);
});
