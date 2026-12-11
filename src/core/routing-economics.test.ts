import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentTarget } from './agent-router.js';
import { recommendTargetForTask, summarizeModelEconomics, type ModelRunSample } from './routing-economics.js';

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
    [['a', 1, 1, 5], ['b', 2, 2, 5], ['c', 1, 0, 0]],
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
    totalCostUsd: 3,
    averageCostUsd: 0.75,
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
