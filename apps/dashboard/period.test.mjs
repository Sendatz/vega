import { test } from "node:test";
import assert from "node:assert/strict";
import { overview, ask } from "./metrics.mjs";
import { parseRange } from "./time-range.mjs";
const from = Date.parse("2026-12-13T21:32:00Z");
const to = from + 97 * 60000;
const stamp = (ms) => new Date(ms).toISOString();

test("exact custom windows keep equal comparison intervals, include the left boundary and exclude the right", () => {
  const timestamps = [
    from - (to - from) - 1,
    from - (to - from),
    from - 1,
    from,
    from + 1,
    to - 1,
    to,
  ];
  const data = overview({
    repo: "repo",
    now: to + 600000,
    range: { from, to },
    prs: timestamps.map((t, i) => ({
      number: i + 1,
      mergedAt: stamp(t),
      createdAt: stamp(t - 60000),
    })),
    samples: timestamps.map((t, i) => ({
      runId: i + 1,
      timestamp: stamp(t),
      attempt: 1,
      passed: true,
    })),
  });
  assert.equal(data.previous.merged, 2);
  assert.equal(data.current.merged, 3);
  assert.equal(data.current.firstTotal, 3);
  assert.equal(data.series[0].start, stamp(from));
  assert.equal(data.series.at(-1).end, stamp(to));
  assert.equal(
    data.series.reduce((n, b) => n + b.merged, 0),
    3,
  );
  assert.equal(
    data.series.reduce((n, b) => n + b.previous, 0),
    2,
  );
  assert.equal(data.explore.rows.filter((r) => r.inWindow).length, 3);
  assert.equal(data.updatedAt, stamp(to + 600000));
  assert.match(ask(data, "マージ").answer, /3 件/);
});

test("task creation, PR opening, task brief and current queue age stay distinct for historical queries", () => {
  const data = overview({
    repo: "repo",
    now: to + 600000,
    range: { from, to },
    items: [
      {
        id: "task-1",
        stage: "merged",
        pr: 4,
        title: "Example",
        titleJa: "例",
        createdAt: stamp(from),
        updatedAt: stamp(to + 2),
        contract: "Some brief",
        descriptionJa: "作業の説明",
      },
      {
        id: "task-2",
        stage: "in-progress",
        createdAt: stamp(to),
        updatedAt: stamp(to),
      },
    ],
    prs: [
      {
        number: 4,
        createdAt: stamp(from + 60000),
        mergedAt: stamp(from + 120000),
      },
    ],
  });
  const one = data.explore.rows.find((r) => r.id === "task-1");
  assert.equal(one.createdAt, stamp(from));
  assert.equal(one.prCreatedAt, stamp(from + 60000));
  assert.equal(one.minutes, 2);
  assert.equal(one.prMinutes, 1);
  assert.equal(one.description, "Some brief");
  assert.equal(one.descriptionJa, "作業の説明");
  assert.equal(one.titleJa, "例");
  assert.equal(
    data.explore.rows.find((r) => r.id === "task-2").stageMinutes,
    10,
  );
});

test("time buckets partition odd milliseconds including a sub-minute period", () => {
  const end = from + 15555;
  const range = parseRange(new URLSearchParams({ from, to: end }), end);
  const data = overview({
    range,
    now: end,
    repo: "r",
    prs: [{ number: 1, mergedAt: stamp(end - 1) }],
  });
  assert.equal(data.series.at(-1).merged, 1);
  for (let i = 1; i < data.series.length; i++)
    assert.equal(data.series[i].start, data.series[i - 1].end);
});

import { reconcileClosed } from "./server.mjs";
test("merges outside both historical windows stay out of live WIP", () => {
  const items = reconcileClosed(
    [{ id: "task-1", stage: "review-passed", pr: 7, updatedAt: stamp(from) }],
    [{ number: 7, closedAt: stamp(to + 1), mergedAt: stamp(to + 1) }],
  );
  const data = overview({
    repo: "repo",
    now: to + 60000,
    range: { from, to },
    items,
    prs: [],
  });
  assert.equal(data.current.merged, 0);
  assert.equal(data.explore.rows[0].stage, "merged");
  assert.equal(data.explore.rows[0].active, false);
});

import { health } from "./health.mjs";
test("Ask uses measured health and Japanese task details with a JST timestamp", () => {
  const rows = [
    {
      id: "task-8",
      createdAt: stamp(from),
      titleJa: "実装する",
      descriptionJa: "期限を設定",
      failures: 0,
      active: true,
      stageMinutes: 1440,
    },
  ];
  const explore = { rows, attempts: [] };
  const snapshot = {
    explore,
    health: health({ ...explore, ci: null, from, to }),
  };
  const answer = ask(snapshot, "開発プロセスの健全性は？");
  assert.match(answer.answer, /CI 失敗率は 不明/);
  assert.match(answer.answer, /滞留は 1 件/);
  assert.deepEqual(answer.sources, ["#health"]);
  assert.match(
    ask(snapshot, "task-8の内容は？").answer,
    /実装する.*6:32:00 JST.*期限を設定/,
  );
});
test("all views count a reconciled merge even if the time-filtered PR feed misses it", () => {
  const mergedAt = stamp(from + 300000);
  const items = reconcileClosed(
    [{ id: "task-7", stage: "review-passed", pr: 7, createdAt: stamp(from) }],
    [{ number: 7, closedAt: mergedAt, mergedAt }],
  );
  for (const prs of [[], [{ number: 7, mergedAt }]]) {
    const data = overview({
      repo: "repo",
      now: to,
      range: { from, to },
      items,
      prs,
    });
    const signals = health({ ...data.explore, from, to, ci: null });
    assert.equal(signals.merged, 1);
    assert.equal(data.current.merged, 1);
    assert.equal(
      data.series.reduce((count, bin) => count + bin.merged, 0),
      1,
    );
    assert.equal(data.current.cycle, 5);
  }
});
