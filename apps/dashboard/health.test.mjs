import test from "node:test";
import assert from "node:assert/strict";
import { health, errorBudget } from "./health.mjs";

const day = 86400000;
const range = { from: day, to: day * 1.5 };
const merged = { inWindow: true };

test("throughput uses the exact window and review attempts stay separate from merges", () => {
  const result = health({
    ...range,
    rows: [merged, merged, { inWindow: false, minutes: 900 }],
    attempts: [{}, {}, {}],
    ci: null,
  });
  assert.equal(result.merged, 2);
  assert.equal(result.mergesPerDay, 4);
  assert.equal(result.attempts, 3);
  assert.equal(result.cycle.count, 0);
  assert.equal(result.ci.unknown, 2);
  assert.equal(result.ci.failureRate, null);
  assert.equal(errorBudget(result.ci, 95), null);
});

test("P50 uses the median, P95 uses nearest rank and each clock has its own coverage", () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    ...merged,
    minutes: 19 - i,
    prMinutes: [4, 1, null, -1, Infinity][i],
  }));
  const result = health({ ...range, rows, attempts: [], ci: null });
  assert.deepEqual(result.cycle, { count: 20, p50: 9.5, p95: 18 });
  assert.deepEqual(result.pr, { count: 2, p50: 2.5, p95: 4 });
});

test("WIP includes all active records and separates missing stage times from fresh work", () => {
  const result = health({
    ...range,
    rows: [
      ...[1439, 1440, 2400, null].map((stageMinutes) => ({
        active: true,
        stageMinutes,
      })),
      { active: false, stageMinutes: 2000 },
    ],
    attempts: [],
    ci: null,
  });
  assert.deepEqual(result.wip, { total: 4, measured: 3, stale: 2 });
  assert.equal(result.mergesPerDay, 0);
  assert.deepEqual(result.pr, { count: 0, p50: null, p95: null });
});

test("only definitive CI results contribute to rates and the local failure allowance", () => {
  const { ci } = health({
    ...range,
    rows: Array(24).fill(merged),
    attempts: [],
    ci: { success: 19, failed: 1, pending: 3 },
  });
  assert.equal(ci.completed, 20);
  assert.equal(ci.unknown, 1);
  assert.equal(ci.failureRate, 5);
  assert.equal(ci.successRate, 95);
  assert.equal(errorBudget(ci, null), null);
  assert.deepEqual(errorBudget(ci, 90), { allowed: 2, remaining: 1 });
  assert.deepEqual(errorBudget(ci, 95), { allowed: 1, remaining: 0 });
  assert.deepEqual(errorBudget(ci, 99), { allowed: 0, remaining: -1 });
  assert.deepEqual(errorBudget({ completed: 1000, failed: 1 }, 99.9), {
    allowed: 1,
    remaining: 0,
  });
});

test("pending-only CI gives no verdict, while a known success means zero failures", () => {
  const sample = { ...range, rows: [merged], attempts: [] };
  const pending = health({
    ...sample,
    ci: { success: 0, failed: 0, pending: 1 },
  });
  assert.equal(pending.ci.pending, 1);
  assert.equal(pending.ci.successRate, null);
  assert.equal(pending.ci.failureRate, null);
  assert.equal(errorBudget(pending.ci, 99), null);
  const passing = health({
    ...sample,
    ci: { success: 1, failed: 0, pending: 0 },
  });
  assert.equal(passing.ci.failureRate, 0);
  assert.deepEqual(errorBudget(passing.ci, 100), { allowed: 0, remaining: 0 });
});

test("rolling counts use complete half-open intervals and leave gaps for unobserved CI", () => {
  const rows = [
    [0, "success"],
    [1, "failure"],
    [6, "pending"],
    [18, "success"],
    [23, null],
  ].map(([hour, ci]) => ({
    ...merged,
    mergedAt: new Date(hour * 3600000).toISOString(),
    ci,
  }));
  const { rolling } = health({
    from: 0,
    to: day,
    rows,
    attempts: [],
    ci: { success: 2, failed: 1, pending: 1 },
  });
  assert.deepEqual(rolling[0], {
    from: 0,
    to: 21600000,
    merged: 2,
    completed: 2,
    failed: 1,
  });
  assert.equal(rolling[1].merged, 2);
  assert.equal(rolling[1].failed, 1);
  assert.equal(rolling[2].failed, null);
  assert.deepEqual(rolling.at(-1), {
    from: 64800000,
    to: day,
    merged: 2,
    completed: 1,
    failed: 0,
  });
});

test("very short ranges retain their final millisecond without duplicate rolling points", () => {
  const { rolling } = health({
    from: 0,
    to: 11,
    rows: [{ ...merged, mergedAt: new Date(10).toISOString(), ci: "failure" }],
    attempts: [],
    ci: { success: 0, failed: 1, pending: 0 },
  });
  assert.equal(new Set(rolling.map((point) => point.to)).size, rolling.length);
  assert.equal(rolling.at(-1).to, 11);
  assert.equal(rolling.at(-1).failed, 1);
});
