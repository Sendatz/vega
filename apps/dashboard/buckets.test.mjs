import test from "node:test";
import assert from "node:assert/strict";
import {
  STEPS,
  buildBuckets,
  chooseAutoStep,
  comparisonRange,
  parseStep,
} from "./buckets.mjs";
import { METRICS_CATALOG, percentiles } from "./stats.mjs";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const JST = 9 * HOUR;
const local = (t) => t + JST;

test("steps parse from names, allowed milliseconds and auto, and reject everything else", () => {
  assert.equal(parseStep("auto"), "auto");
  assert.equal(parseStep(undefined), "auto");
  assert.equal(parseStep("15m"), 15 * MIN);
  assert.equal(parseStep("1w"), 7 * DAY);
  assert.equal(parseStep(3 * HOUR), 3 * HOUR);
  assert.equal(parseStep(String(HOUR)), HOUR);
  assert.deepEqual(Object.keys(STEPS), ["1m", "5m", "15m", "30m", "1h", "3h", "6h", "12h", "1d", "1w"]);
  for (const bad of ["2m", "", "AUTO", 90_000, -1, 0, NaN, {}, "1y"])
    assert.throws(() => parseStep(bad), RangeError);
});

test("auto step keeps every viewport between roughly 30 and 240 readable buckets", () => {
  assert.equal(chooseAutoStep(HOUR), MIN);
  assert.equal(chooseAutoStep(DAY), 15 * MIN);
  assert.equal(chooseAutoStep(7 * DAY), HOUR);
  assert.equal(chooseAutoStep(30 * DAY), 6 * HOUR);
  assert.equal(chooseAutoStep(DAY + MIN), 15 * MIN);
  assert.equal(chooseAutoStep(365 * DAY), 7 * DAY);
  assert.throws(() => chooseAutoStep(0), RangeError);
});

test("24 hours become 15 minute buckets on :00 :15 :30 :45 and keep the exact edges", () => {
  const from = Date.UTC(2026, 11, 14, 3, 7, 31);
  const to = from + DAY;
  const { stepMs, buckets, partialFrom } = buildBuckets(from, to, "auto");
  assert.equal(stepMs, 15 * MIN);
  assert.equal(buckets[0].start, from);
  assert.equal(buckets.at(-1).end, to);
  assert.equal(buckets.length, 97);
  for (const [i, b] of buckets.entries()) {
    if (i > 0) assert.equal(local(b.start) % (15 * MIN), 0);
    if (i < buckets.length - 1) assert.equal(local(b.end) % (15 * MIN), 0);
    if (i > 0) assert.equal(b.start, buckets[i - 1].end);
    assert.equal(b.partial, b.end - b.start < stepMs);
  }
  assert.equal(buckets[0].partial, true);
  assert.equal(partialFrom, buckets.at(-1).start);
});

test("24 hours and one minute never collapse into two buckets", () => {
  const from = Date.UTC(2026, 11, 14, 0, 0);
  const { stepMs, buckets } = buildBuckets(from, from + DAY + MIN);
  assert.equal(stepMs, 15 * MIN);
  assert.ok(buckets.length >= 96);
});

test("a fully aligned range has no partial buckets", () => {
  const from = Date.UTC(2026, 11, 13, 15, 0);
  const { buckets, partialFrom } = buildBuckets(from, from + DAY, "1h");
  assert.equal(buckets.length, 24);
  assert.equal(partialFrom, null);
  assert.ok(buckets.every((b) => !b.partial));
});

test("daily buckets align to local midnight and weekly buckets to local Monday", () => {
  const from = Date.UTC(2026, 11, 1, 5, 0);
  const days = buildBuckets(from, from + 4 * DAY, "1d", JST).buckets;
  for (const b of days.slice(1)) assert.equal(local(b.start) % DAY, 0);
  const weeks = buildBuckets(from, from + 30 * DAY, "1w", JST).buckets;
  for (const b of weeks.slice(1)) {
    assert.equal(local(b.start) % DAY, 0);
    assert.equal(new Date(local(b.start)).getUTCDay(), 1);
  }
  const utc = buildBuckets(from, from + 3 * DAY, "1d", 0).buckets;
  assert.equal(utc[1].start % DAY, 0);
});

test("invalid ranges, offsets and runaway bucket counts are rejected", () => {
  assert.throws(() => buildBuckets(10, 10), RangeError);
  assert.throws(() => buildBuckets(10, 5), RangeError);
  assert.throws(() => buildBuckets(0.5, 5), RangeError);
  assert.throws(() => buildBuckets(0, DAY, "auto", 15 * HOUR), RangeError);
  assert.throws(() => buildBuckets(0, 365 * DAY, "1m"), RangeError);
});

test("comparison ranges cover none, previous period and one week earlier", () => {
  const from = 10 * DAY;
  const to = 12 * DAY;
  assert.equal(comparisonRange(from, to, "none"), null);
  assert.equal(comparisonRange(from, to), null);
  assert.deepEqual(comparisonRange(from, to, "previous"), { from: 8 * DAY, to: from });
  assert.deepEqual(comparisonRange(from, to, "P7D"), { from: 3 * DAY, to: 5 * DAY });
  assert.throws(() => comparisonRange(from, to, "P1Y"), RangeError);
});

test("percentiles share one definition for empty, odd and even samples", () => {
  assert.deepEqual(percentiles([]), { count: 0, p50: null, p75: null, p90: null, p95: null, p99: null });
  assert.deepEqual(percentiles([5, -1, NaN, Infinity, null]), { count: 1, p50: 5, p75: 5, p90: 5, p95: 5, p99: 5 });
  const hundred = Array.from({ length: 100 }, (_, i) => 100 - i);
  assert.deepEqual(percentiles(hundred), { count: 100, p50: 50.5, p75: 75, p90: 90, p95: 95, p99: 99 });
});

test("the metrics catalog describes every measure with unit and good direction", () => {
  const ids = METRICS_CATALOG.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ["throughput", "cycle.p95", "pr.p50", "firstPass", "ci.successRate", "ci.failed", "rework", "stops", "wip", "dwell.p90"])
    assert.ok(ids.includes(id), id);
  for (const m of METRICS_CATALOG) {
    assert.ok(["count", "minutes", "percent"].includes(m.unit));
    assert.ok(["up", "down", "neutral"].includes(m.goodDirection));
    assert.ok(m.label && m.description);
  }
});
