import assert from "node:assert/strict";
import test from "node:test";
import { parseRange, shiftRange } from "./time-range.mjs";

const now = Date.parse("2026-12-14T08:00:00.123Z");
const parse = (query) => parseRange(new URLSearchParams(query), now);

test("legacy day ranges end at now and default to the last 24 hours", () => {
  for (const [query, start] of [
    ["", "2026-12-13"],
    ["q=review", "2026-12-13"],
    ["days=1", "2026-12-13"],
    ["days=7", "2026-12-07"],
    ["days=30", "2026-11-14"],
  ]) {
    assert.deepEqual(parse(query), {
      from: Date.parse(start + "T08:00:00.123Z"),
      to: now,
    });
  }
});

test("rolling windows accept arbitrary whole minutes, including long histories", () => {
  assert.deepEqual(parse("minutes=97&q=review"), {
    from: Date.parse("2026-12-14T06:23:00.123Z"),
    to: now,
  });
  assert.deepEqual(parse("minutes=5256000"), {
    from: now - 315360000000,
    to: now,
  });
});

test("fixed windows preserve exact epoch milliseconds and may end at now", () => {
  assert.deepEqual(parse("from=0&to=1"), { from: 0, to: 1 });
  assert.deepEqual(parse("from=-1&to=" + now), { from: -1, to: now });
  assert.deepEqual(parse("from=100&to=999&q=review"), { from: 100, to: 999 });
});

test("rejects malformed, missing, future, empty or reversed ranges", () => {
  for (const query of [
    "days=",
    "days=2",
    "days=7.0",
    "days=01",
    "minutes=",
    "minutes=0",
    "minutes=-1",
    "minutes=1.5",
    "minutes=1e3",
    "minutes=+12",
    "minutes=0x10",
    "minutes=999999999999",
    "from=0",
    "to=100",
    "from=&to=1",
    "from=0&to=",
    "from=1.5&to=2",
    "from=1&to=2x",
    "from=1&to=1",
    "from=2&to=1",
    "from=0&to=" + (now + 1),
    "from=-8640000000000001&to=1",
  ])
    assert.throws(() => parse(query), RangeError, query);
});

test("rejects mixed and repeated range parameters", () => {
  for (const query of [
    "days=1&minutes=1",
    "minutes=1&from=0&to=1",
    "days=1&from=0&to=1",
    "days=1&to=1",
    "minutes=1&from=0",
    "days=7&days=7",
    "minutes=1&minutes=2",
    "from=0&from=1&to=2",
    "from=0&to=1&to=2",
  ])
    assert.throws(() => parse(query), RangeError, query);
});

test("stepping back freezes a rolling window and preserves its width in both directions", () => {
  const previous = shiftRange({ minutes: 15 }, -1, now);
  assert.deepEqual(previous, { from: now - 1_800_000, to: now - 900_000 });
  const before = shiftRange(previous, -1, now);
  assert.deepEqual(before, { from: now - 2_700_000, to: previous.from });
  assert.deepEqual(shiftRange(before, 1, now), previous);
  assert.deepEqual(shiftRange(previous, 0, now), { minutes: 15 });
});

test("forward navigation stops at now without rounding exact durations", () => {
  assert.deepEqual(
    shiftRange({ from: now - 61_000, to: now - 1_000 }, 1, now),
    { minutes: 1 },
  );
  const range = { from: now - 301, to: now - 200 };
  assert.deepEqual(shiftRange(range, 1, now), {
    from: now - 200,
    to: now - 99,
  });
  assert.deepEqual(shiftRange(range, 0, now), { from: now - 101, to: now });
});
