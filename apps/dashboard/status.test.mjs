import assert from "node:assert/strict";
import test from "node:test";
import { statusSeries } from "./status.mjs";

const at = (hour) => new Date(Date.UTC(2026, 0, 1, hour)).toISOString();
const bins = [1, 2, 3].map((hour) => ({ start: at(hour), end: at(hour + 1) }));

test("counts each task once just before the start and each exclusive end", () => {
  const points = statusSeries(
    [
      {
        createdAt: at(0),
        stage: "merged",
        history: [
          { at: at(0), to: "created" },
          { at: at(2), to: "checks-passed" },
          { at: at(1), to: "base-result-recorded" },
          { at: at(2), to: "in-progress" },
          { at: at(3), to: "review-passed" },
          { at: at(4), to: "merged" },
        ],
      },
      { createdAt: at(1), stage: "created" },
      { createdAt: at(4), stage: "created" },
    ],
    bins,
  );
  const zero = {
    created: 0,
    "base-result-recorded": 0,
    "in-progress": 0,
    "checks-passed": 0,
    "review-passed": 0,
    merged: 0,
    stopped: 0,
  };
  assert.deepEqual(points, [
    { ...zero, at: at(1), created: 1, total: 1 },
    { ...zero, at: at(2), created: 1, "base-result-recorded": 1, total: 2 },
    { ...zero, at: at(3), created: 1, "in-progress": 1, total: 2 },
    { ...zero, at: at(4), created: 1, "review-passed": 1, total: 2 },
  ]);
});

test("uses the merge time even when the local observation arrives later or is missing", () => {
  const task = {
    stage: "merged",
    updatedAt: at(0),
    landing: { mergedAt: at(2) },
    history: [{ at: at(0), to: "checks-passed" }],
  };
  const observed = {
    ...task,
    history: [...task.history, { at: at(5), to: "merged" }],
  };
  const points = statusSeries([task, observed], bins);
  assert.deepEqual(
    points.map((p) => p["checks-passed"]),
    [2, 2, 0, 0],
  );
  assert.deepEqual(
    points.map((p) => p.merged),
    [0, 0, 2, 2],
  );
});

test("counts stopped tasks from the stop record, closure history or dated fallback", () => {
  const task = { stage: "stopped", createdAt: at(0), updatedAt: at(3) };
  const points = statusSeries(
    [
      { ...task, stop: { at: at(1) } },
      { ...task, history: [{ at: at(2), to: "stopped" }] },
      task,
    ],
    bins,
  );
  assert.deepEqual(
    points.map((p) => p.stopped),
    [0, 1, 2, 3],
  );
  assert.deepEqual(
    points.map((p) => p.created),
    [3, 2, 1, 0],
  );
});

test("does not backdate a current stage or count unrecognised or undated records", () => {
  const items = [
    { stage: "review-passed", updatedAt: at(3) },
    { stage: "stopped" },
    { stage: "unknown", createdAt: at(1) },
    { history: [{ at: "invalid", to: "created" }] },
    { stage: "in-progress", createdAt: at(5), updatedAt: at(1) },
  ];
  const points = statusSeries(items, bins);
  assert.deepEqual(
    points.map((p) => p.total),
    [0, 0, 0, 1],
  );
  assert.equal(points.at(-1)["review-passed"], 1);
  assert.deepEqual(statusSeries(items, []), []);
});

test("a dated update can return to a previous stage without rewriting earlier snapshots", () => {
  const task = {
    stage: "in-progress",
    updatedAt: at(2),
    history: [
      { at: at(0), to: "in-progress" },
      { at: at(1), to: "checks-passed" },
    ],
  };
  const points = statusSeries([task], bins);
  assert.deepEqual(
    points.map((p) => p["in-progress"]),
    [1, 0, 1, 1],
  );
});
