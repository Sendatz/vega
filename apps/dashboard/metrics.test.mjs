import test from "node:test";
import assert from "node:assert/strict";
import { overview, ask } from "./metrics.mjs";
test("landing fallback, PR cycle, failures, task window/order and exact attempt dedup", () => {
  const now = Date.parse("2026-12-14T00:00:00Z");
  const x = overview({
    repo: "Sendatz/vega",
    now,
    days: 1,
    items: [
      {
        id: "task-12",
        title: "later",
        createdAt: "2026-12-13T10:00:00Z",
        updatedAt: "2026-12-13T23:00:00Z",
        landing: { prNumber: 12, mergedAt: "2026-12-13T22:00:00Z" },
        failedVerdicts: 3,
      },
      {
        id: "task-1",
        createdAt: "2026-12-13T01:00:00Z",
        updatedAt: "2026-12-13T20:00:00Z",
        landing: { prNumber: 1, mergedAt: "2026-12-13T21:00:00Z" },
        failedVerdicts: 1,
      },
      { id: "old", updatedAt: "2026-12-12T01:00:00Z" },
    ],
    prs: [
      {
        number: 12,
        createdAt: "2026-12-13T12:00:00Z",
        mergedAt: "2026-12-13T22:00:00Z",
        mergeCommit: { oid: "sha12" },
      },
      {
        number: 1,
        createdAt: "2026-12-13T02:00:00Z",
        mergedAt: "2026-12-13T21:00:00Z",
        mergeCommit: { oid: "sha1" },
      },
    ],
    samples: [
      {
        prNumber: 12,
        attempt: 1,
        createdAt: "2026-12-13T11:00:00Z",
        conclusion: "success",
      },
      {
        prNumber: 12,
        attempt: 1,
        createdAt: "2026-12-13T11:00:00Z",
        conclusion: "success",
      },
      {
        prNumber: 1,
        attempt: 2,
        createdAt: "2026-12-13T12:00:00Z",
        conclusion: "failure",
      },
    ],
    runs: [
      {
        headSha: "sha12",
        conclusion: "failure",
        status: "completed",
        completedAt: "2026-12-13T22:30:00Z",
      },
      {
        headSha: "sha12",
        conclusion: "success",
        status: "completed",
        completedAt: "2026-12-13T22:20:00Z",
      },
      { headSha: "irrelevant", conclusion: "success" },
    ],
  });
  assert.deepEqual(
    x.tasks.map((t) => t.id),
    ["task-12", "task-1"],
  );
  assert.equal(x.tasks[0].failures, 3);
  assert.equal(x.current.cycle, 960);
  assert.equal(x.current.firstPass, 100);
  assert.deepEqual(x.ci, { success: 0, failed: 1, pending: 0 });
  assert.match(ask(x, "task-12").answer, /task-12/);
  assert.doesNotMatch(ask(x, "task-12").answer, /task-1 は/);
  assert.match(ask(x, "初回合格率").answer, /100%/);
  assert.match(ask(x, "リードタイム").answer, /960 分/);
  assert.match(ask(x, "前期間と比べてどう変わった？").answer, /2 件/);
  assert.match(ask(x, "あれからどうなった？").answer, /2 件/);
});
test("unknown CI remains unknown and average median uses one decimal", () => {
  const x = overview({
    repo: "r",
    now: 100 * 86400000,
    days: 1,
    prs: [
      {
        number: 1,
        createdAt: new Date(99 * 86400000).toISOString(),
        mergedAt: new Date(99.1 * 86400000).toISOString(),
      },
      {
        number: 2,
        createdAt: new Date(99 * 86400000).toISOString(),
        mergedAt: new Date(99.3 * 86400000).toISOString(),
      },
    ],
    runs: null,
  });
  assert.equal(x.current.prMinutes, 288);
  assert.equal(x.ci, null);
  assert.match(ask(x, "CI の状況は？").answer, /不明/);
});
test("overview compares adjacent windows and exposes unavailable metrics as null", () => {
  const now = Date.parse("2026-12-14T00:00:00Z");
  const x = overview({
    repo: "Sendatz/vega",
    now,
    days: 1,
    items: [],
    samples: [],
    prs: [
      {
        number: 1,
        createdAt: "2026-12-13T12:00:00Z",
        mergedAt: "2026-12-13T18:00:00Z",
        mergeCommit: { oid: "a" },
      },
    ],
    runs: null,
    warnings: [],
  });
  assert.equal(x.current.merged, 1);
  assert.equal(x.previous.merged, 0);
  assert.equal(x.current.firstPass, null);
  assert.equal(x.ci, null);
  assert.equal(x.series.length, 12);
});
test("ask answers locally and handles absent cost data", () => {
  assert.match(ask({ current: {}, days: 1 }, "コストは？").answer, /いません/);
  assert.match(
    ask(
      { current: { merged: 3 }, previous: { merged: 2 }, days: 1 },
      "あれからどうなった？",
    ).answer,
    /3 件/,
  );
});

test("offline landings, retries across the boundary and CI for only the current cohort", () => {
  const now = Date.parse("2026-12-14T00:00:00Z");
  const timestamp = "2026-12-13T00:00:00Z";
  const item = {
    id: "task-1",
    createdAt: "2026-12-12T23:00:00Z",
    updatedAt: timestamp,
    landing: { prNumber: 1, mergedAt: timestamp, mergeCommitSha: "new" },
  };
  const retry = { timestamp, attempt: 2, runId: "task-1", passed: true };
  const result = overview({
    repo: "r",
    now,
    days: 1,
    items: [
      item,
      {
        landing: {
          prNumber: 2,
          mergedAt: item.createdAt,
          mergeCommitSha: "old",
        },
      },
    ],
    samples: [retry, retry],
    runs: [
      { headSha: "old", status: "completed", conclusion: "failure" },
      { headSha: "new", status: "completed", conclusion: "success" },
    ],
  });
  assert.equal(result.current.merged, 1);
  assert.equal(result.current.cycle, 60);
  assert.equal(result.current.attempts, 1);
  assert.equal(result.current.firstTotal, 0);
  assert.equal(result.current.reviewed, 1);
  assert.equal(result.tasks[0].minutes, 60);
  assert.deepEqual(result.ci, { success: 1, failed: 0, pending: 0 });
});

test("first-pass and reviewed metrics count distinct jobs within each run", () => {
  const timestamp = "2026-12-13T00:00:00Z";
  const sample = { runId: "run-1", prNumber: 1, attempt: 1, timestamp };
  const { current } = overview({
    now: Date.parse("2026-12-14T00:00:00Z"),
    days: 1,
    samples: [
      { ...sample, jobId: "lint", passed: true },
      { ...sample, jobId: "test", passed: false },
      { ...sample, jobId: "test", attempt: 2, passed: true },
    ],
  });
  const { firstPass, firstPassed, firstTotal, reviewed } = current;
  assert.deepEqual(
    { firstPass, firstPassed, firstTotal, reviewed },
    { firstPass: 50, firstPassed: 1, firstTotal: 2, reviewed: 2 },
  );
});

test("cycle and PR lead medians exclude negative durations and retain zero", () => {
  const mergedAt = "2026-12-13T12:00:00Z";
  const prs = [
    { number: 1, mergedAt, createdAt: "2026-12-13T13:00:00Z" },
    { number: 2, mergedAt, createdAt: "2026-12-13T10:00:00Z" },
    { number: 3, mergedAt, createdAt: mergedAt },
  ];
  const { current } = overview({
    now: Date.parse("2026-12-14T00:00:00Z"),
    days: 1,
    prs,
    items: prs.map(({ number, createdAt }) => ({
      prNumber: number,
      createdAt,
    })),
  });
  const { cycle, prMinutes } = current;
  assert.deepEqual({ cycle, prMinutes }, { cycle: 60, prMinutes: 60 });
});

test("explorer keeps stale open work, missing PR tasks, exact CI and per-bin drilldowns", () => {
  const now = Date.parse("2026-12-14T00:00:00Z");
  const at = new Date(now - 3600000).toISOString();
  const old = new Date(now - 5 * 86400000).toISOString();
  const x = overview({
    repo: "test",
    now,
    days: 1,
    items: [
      {
        id: "a",
        createdAt: old,
        updatedAt: old,
        stage: "review-passed",
        history: [{ at: old, to: "review-passed", cause: "verdict" }],
      },
      { id: "b", createdAt: old, updatedAt: old, stage: "stopped" },
      {
        id: "c",
        pr: 12,
        createdAt: old,
        updatedAt: at,
        stage: "review-passed",
      },
    ],
    prs: [
      { number: 12, mergedAt: at, mergeCommit: { oid: "yes" } },
      { number: 13, mergedAt: at },
    ],
    runs: [{ headSha: "yes", status: "completed", conclusion: "failure" }],
    samples: [{ timestamp: at, passed: false, attempt: 1, runId: "a" }],
  });
  assert.deepEqual(
    x.explore.rows.filter((x) => x.active).map((x) => x.id),
    ["a"],
  );
  assert.equal(x.explore.rows.filter((x) => x.inWindow).length, 2);
  assert.equal(x.explore.rows.find((x) => x.id === "c").ci, "failure");
  assert.equal(x.explore.rows.find((x) => x.id === "a").stageMinutes, 7200);
  assert.equal(x.series.at(-1).firstPass, 0);
  assert.equal(x.series.at(-1).cycle, 7140);
  assert.equal(x.explore.attempts.length, 1);
});
test("explorer preserves recorded event semantics and gate failure evidence", () => {
  const at = "2026-12-13T12:00:00Z";
  const x = overview({
    repo: "test",
    now: Date.parse("2026-12-14T00:00:00Z"),
    days: 1,
    items: [{
      id: "task-1",
      createdAt: at,
      updatedAt: at,
      stage: "in-progress",
      failedVerdicts: 1,
      lastGate: { failing: ["test:unit"], ranAt: at },
      history: [
        { at, from: "checks-passed", to: "in-progress", cause: "verdict", note: "空欄を含むケースを追加してください" },
      ],
    }],
  });
  const row = x.explore.rows[0];
  assert.deepEqual(row.history[0], {
    at: new Date(at).toISOString(),
    from: "checks-passed",
    to: "in-progress",
    cause: "verdict",
    note: "空欄を含むケースを追加してください",
  });
  assert.deepEqual(row.lastGate, { failing: ["test:unit"] });
  assert.equal(row.failures, 1);
});
test("active gate badges use only the latest in-progress gate event and confirm dependencies from PR records", () => {
  const at = "2026-12-13T12:00:00Z";
  const parent = { number: 11, state: "OPEN", baseRefName: "main", headRefName: "feature/a", isCrossRepository: false };
  const child = { number: 12, state: "OPEN", baseRefName: "feature/a", headRefName: "feature/b", isCrossRepository: false };
  const x = overview({
    repo: "test",
    now: Date.parse("2026-12-14T00:00:00Z"),
    days: 1,
    pullRequests: [parent, child],
    items: [
      { id: "task-12", pr: 12, createdAt: at, updatedAt: at, stage: "in-progress", history: [{ at, to: "in-progress", cause: "gate", note: "AssertionError: expected 1 to equal 2" }] },
      { id: "task-13", pr: 13, createdAt: at, updatedAt: at, stage: "in-progress", history: [{ at, to: "in-progress", cause: "gate", note: "ENOSPC: no space left" }] },
      { id: "task-14", pr: 14, createdAt: at, updatedAt: at, stage: "in-progress", history: [{ at, to: "in-progress", cause: "gate", note: "test:unit exit 1" }] },
      { id: "task-15", pr: 15, createdAt: at, updatedAt: at, stage: "checks-passed", history: [{ at, to: "in-progress", cause: "gate", note: "TS2322" }, { at, to: "checks-passed", cause: "observed" }] },
    ],
  });
  const byId = new Map(x.explore.rows.map((row) => [row.id, row]));
  assert.deepEqual(byId.get("task-12").gateLabels, ["implementation"]);
  assert.equal(byId.get("task-12").parentPr, 11);
  assert.deepEqual(byId.get("task-13").gateLabels, ["infrastructure"]);
  assert.deepEqual(byId.get("task-14").gateLabels, []);
  assert.deepEqual(byId.get("task-15").gateLabels, []);
  assert.equal(byId.get("task-15").parentPr, undefined);
});
test("factory questions distinguish live backlog from slow merged work", () => {
  const snapshot = {
    repo: "org/repo",
    days: 1,
    current: { merged: 100 },
    explore: {
      rows: [
        {
          id: "task-3",
          pr: 3,
          stage: "review-passed",
          stageMinutes: 350,
          active: true,
        },
        { id: "task-4", pr: 4, stage: "merged", minutes: 80, inWindow: true },
      ],
    },
  };
  assert.match(ask(snapshot, "今どこで詰まってる？").answer, /task-3 350/);
  assert.deepEqual(ask(snapshot, "遅いタスク").sources, [
    "https://github.com/org/repo/pull/4",
  ]);
  assert.match(ask(snapshot, "目標ペース").answer, /100.0%/);
});

test("CI warnings follow the latest run per merge in the selected interval", () => {
  const from = Date.parse("2026-01-01T00:00:00Z");
  const to = from + 3600000;
  const pr = (number, time = from, oid = String(number)) => ({
    number,
    mergedAt: new Date(time).toISOString(),
    mergeCommit: { oid },
  });
  const run = (headSha, conclusion, status = "completed") => ({
    headSha,
    conclusion,
    status,
    updatedAt: new Date(to).toISOString(),
  });
  const input = {
    now: to,
    range: { from, to },
    warnings: ["別の警告"],
    items: [
      { id: "task-a", pr: 1 },
      { id: "task-b", pr: 1 },
      { id: "old", pr: 8, updatedAt: new Date(from).toISOString() },
    ],
    prs: [
      pr(1),
      pr(2),
      pr(3),
      pr(4),
      pr(5),
      pr(6, from, "4"),
      pr(7, to),
      pr(8, from - 1),
      pr(9, from, null),
      pr(10),
    ],
  };
  const data = overview({
    ...input,
    runs: [
      { ...run("1", "success"), updatedAt: new Date(from).toISOString() },
      run("1", "cancelled"),
      run("3", "", "in_progress"),
      run("4", "success"),
      run("5", "timed_out"),
      run("10", "skipped"),
    ],
  });
  assert.equal(data.current.merged, 8);
  assert.deepEqual(data.ci, { success: 2, failed: 1, pending: 1 });
  assert.deepEqual(data.warnings, [
    "別の警告",
    "一部のマージは CI 結果が未取得またはキャンセル済みです。",
  ]);
  const affected = (snapshot) =>
    snapshot.explore.rows.filter((row) => row.ciReason);
  assert.deepEqual(
    affected(data).map((row) => [row.pr, row.ciReason]),
    [
      [1, "キャンセル済み"],
      [2, "一致する CI 実行なし"],
      [9, "マージコミット不明"],
      [10, "スキップ済み"],
    ],
  );
  for (const runs of [[], [run("7", "success")]]) {
    const empty = overview({ ...input, runs });
    assert.equal(affected(empty).length, 8);
    assert.deepEqual(empty.warnings, data.warnings);
  }
  const offline = overview({ ...input, runs: null });
  assert.deepEqual(offline.warnings, input.warnings);
  assert.deepEqual(affected(offline), []);
});

test("overall status reports available measurements without assuming missing counts", () => {
  const result = ask({
    current: { merged: 0 },
    explore: { rows: [{ id: "task-1", active: true, stageMinutes: null }] },
  }, "今どんな感じ？");
  assert.match(result.answer, /選択期間.*マージ.*0\s*件/);
  assert.match(result.answer, /現在.*未完了.*1\s*件/);
  assert.doesNotMatch(result.answer, /前期間|24時間以上|初回合格率/);
  const missing = ask({}, "今どんな感じ？");
  assert.doesNotMatch(missing.answer, /\d+\s*件/);
  assert.deepEqual(missing.sources, []);
});
