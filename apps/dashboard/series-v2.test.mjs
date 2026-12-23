import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { overview } from "./metrics.mjs";
import { collector, dashboard } from "./server.mjs";
import {
  buildDistribution,
  buildEvents,
  buildFlow,
  buildLive,
  buildMeta,
  buildSeries,
  buildSlo,
  buildTaskDetail,
  buildTasksList,
  enrichRows,
  tzLabel,
} from "./series-v2.mjs";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 10, 0, 0);
const at = (minutes) => new Date(T0 + minutes * MIN).toISOString();
const stage = (minutes, from, to, cause = "observed") => ({ at: at(minutes), from, to, cause });

function item(id, created, merged, extra = {}) {
  return {
    id,
    title: id + " title",
    contract: id + " description ".repeat(40),
    createdAt: at(created),
    updatedAt: at(merged ?? created),
    stage: merged == null ? "in-progress" : "merged",
    failedVerdicts: 0,
    ...(merged == null ? {} : { pr: Number(id.slice(1)), landing: { prNumber: Number(id.slice(1)), mergedAt: at(merged), mergeCommitSha: "sha-" + id } }),
    history: [],
    ...extra,
  };
}
const pr = (id, created, merged) => ({
  number: Number(id.slice(1)),
  createdAt: at(created),
  mergedAt: at(merged),
  mergeCommit: { oid: "sha-" + id },
});
const run = (id, conclusion) => ({
  workflowName: "CI",
  headSha: "sha-" + id,
  conclusion,
  status: "completed",
  createdAt: at(0),
  updatedAt: at(1),
});

const items = [
  item("t1", -120, 30, { model: "m1", kind: "change" }),
  item("t2", 10, 70, { model: "m2", kind: "bug" }),
  item("t3", 20, 100, { model: "m1", kind: "change" }),
  item("t4", 30, null, {
    stage: "stopped",
    model: "m2",
    kind: "bug",
    stop: { reason: "user-requested-stop", at: at(150) },
    history: [stage(90, "checks-passed", "in-progress", "verdict")],
  }),
  item("t0", -200, -90, { model: "m1", kind: "change" }),
];
const prs = [pr("t1", -60, 30), pr("t2", 20, 70), pr("t3", 30, 100), pr("t0", -150, -90)];
const runs = [run("t1", "success"), run("t2", "failure"), run("t3", "success"), run("t0", "success")];
const samples = [
  { runId: "t1", jobId: "j1", attempt: 1, passed: true, timestamp: at(5) },
  { runId: "t2", jobId: "j2", attempt: 1, passed: false, timestamp: at(65) },
  { runId: "t2", jobId: "j2", attempt: 2, passed: true, timestamp: at(80) },
  { runId: "t3", jobId: "j3", attempt: 1, passed: true, timestamp: at(70) },
];
const range = { from: T0, to: T0 + 4 * HOUR, step: "1h", tzOffsetMs: 9 * HOUR };
const series = (extra = {}) => buildSeries({ items, samples, prs, runs, ...range, ...extra });
const pick = (result, measure, by = null) => result.series.find((s) => s.measure === measure && s.by === by);

test("one pass fills throughput, cycle percentiles, PR time, first pass, CI, rework and stops per bucket", () => {
  const result = series({
    measures: "throughput,cycle.p50,cycle.p95,pr.p50,firstPass,ci.successRate,ci.failed,rework,stops",
  });
  assert.equal(result.stepMs, HOUR);
  assert.equal(result.buckets.length, 4);
  assert.equal(result.partialFrom, null);
  assert.deepEqual(pick(result, "throughput").values, [1, 2, 0, 0]);
  assert.deepEqual(pick(result, "cycle.p50").values, [150, 70, null, null]);
  assert.deepEqual(pick(result, "cycle.p95").values, [150, 80, null, null]);
  assert.deepEqual(pick(result, "cycle.p50").n, [1, 2, 0, 0]);
  assert.deepEqual(pick(result, "pr.p50").values, [90, 60, null, null]);
  assert.deepEqual(pick(result, "firstPass").values, [100, 50, null, null]);
  assert.deepEqual(pick(result, "firstPass").n, [1, 2, 0, 0]);
  assert.deepEqual(pick(result, "ci.successRate").values, [100, 50, null, null]);
  assert.deepEqual(pick(result, "ci.failed").values, [0, 1, 0, 0]);
  assert.deepEqual(pick(result, "rework").values, [0, 1, 0, 0]);
  assert.deepEqual(pick(result, "stops").values, [0, 0, 1, 0]);
  assert.equal(pick(result, "firstPass").unit, "percent");
  assert.equal(pick(result, "cycle.p50").unit, "minutes");
  assert.equal(result.compare, null);
});

test("by splits a measure per model with its own counts and never invents a group", () => {
  const result = series({ measures: "throughput,cycle.p50", by: "model" });
  assert.deepEqual(pick(result, "throughput", "m1").values, [1, 1, 0, 0]);
  assert.deepEqual(pick(result, "throughput", "m2").values, [0, 1, 0, 0]);
  assert.deepEqual(pick(result, "cycle.p50", "m1").values, [150, 80, null, null]);
  assert.equal(pick(result, "throughput"), undefined);
  const byKind = series({ measures: "throughput", by: "kind" });
  assert.deepEqual(pick(byKind, "throughput", "change").values, [1, 1, 0, 0]);
  assert.throws(() => series({ by: "color" }), RangeError);
});

test("compare returns an index aligned series for the previous period and for one week earlier", () => {
  const previous = series({ measures: "throughput", compare: "previous" });
  assert.equal(previous.compare.shiftMs, 4 * HOUR);
  assert.deepEqual(previous.compare.range, { from: T0 - 4 * HOUR, to: T0 });
  assert.equal(previous.compare.buckets.length, previous.buckets.length);
  assert.equal(previous.compare.buckets[0].start, T0 - 4 * HOUR);
  assert.deepEqual(pick(previous.compare, "throughput").values, [0, 0, 1, 0]);
  const week = series({ measures: "throughput", compare: "P7D" });
  assert.equal(week.compare.shiftMs, 7 * 24 * HOUR);
  assert.deepEqual(pick(week.compare, "throughput").values, [0, 0, 0, 0]);
  assert.throws(() => series({ compare: "P1Y" }), RangeError);
});

test("rolling transforms smooth over whole buckets and unknown inputs are rejected", () => {
  const rolling = series({ measures: "throughput,cycle.p50", transform: "rolling:2h" });
  assert.deepEqual(pick(rolling, "throughput").values, [1, 3, 2, 0]);
  assert.deepEqual(pick(rolling, "cycle.p50").values, [150, 80, 70, null]);
  assert.throws(() => series({ transform: "ewma:2h" }), RangeError);
  assert.throws(() => series({ measures: "cost" }), RangeError);
  assert.throws(() => series({ measures: "" }), RangeError);
});

test("the open last bucket is flagged so charts can draw it unfinished", () => {
  const result = series({ measures: "throughput", to: T0 + 3 * HOUR + 20 * MIN });
  assert.equal(result.buckets.at(-1).partial, true);
  assert.equal(result.partialFrom, T0 + 3 * HOUR);
});

const flowItems = [
  item("g1", -60, null, { history: [stage(-50, "created", "in-progress")] }),
  item("f1", 0, 250, {
    history: [
      stage(10, "created", "in-progress"),
      stage(40, "in-progress", "checks-passed"),
      stage(50, "checks-passed", "review-passed"),
      stage(250, "review-passed", "merged", "land"),
    ],
  }),
  item("h1", 0, 130, {
    history: [
      stage(5, "created", "in-progress"),
      stage(20, "in-progress", "checks-passed"),
      stage(30, "checks-passed", "review-passed"),
      stage(130, "review-passed", "merged", "land"),
    ],
  }),
];

test("flow reports aligned WIP, arrivals, departures and exposes the review-passed to merged wait", () => {
  const flow = buildFlow({ items: flowItems, from: T0, to: T0 + 6 * HOUR, step: "1h", tzOffsetMs: 9 * HOUR });
  assert.deepEqual(flow.arrivals, [2, 0, 0, 0, 0, 0]);
  assert.deepEqual(flow.departures, [0, 0, 1, 0, 1, 0]);
  assert.deepEqual(flow.wip, [3, 3, 2, 2, 1, 1]);
  assert.deepEqual(flow.dwell["review-passed"], { p50: 150, p90: 200, count: 2 });
  assert.deepEqual(flow.dwell["in-progress"], { p50: 22.5, p90: 30, count: 2 });
  assert.deepEqual(flow.dwell["checks-passed"], { p50: 10, p90: 10, count: 2 });
  assert.equal(flow.dwell.merged, undefined);
});

test("flow dwell only counts stays that finished inside the range", () => {
  const flow = buildFlow({ items: flowItems, from: T0 + 3 * HOUR, to: T0 + 6 * HOUR, step: "1h", tzOffsetMs: 9 * HOUR });
  assert.deepEqual(flow.dwell, { "review-passed": { p50: 200, p90: 200, count: 1 } });
  assert.deepEqual(flow.wip, [2, 1, 1]);
});

function context(now = T0 + 6 * HOUR, source = items, extra = {}) {
  const snapshot = overview({
    repo: "example/project",
    now,
    observedAt: now,
    range: { from: now - 24 * HOUR, to: now },
    items: source,
    samples,
    prs,
    runs,
    warnings: [],
  });
  return { rows: enrichRows(snapshot.explore.rows, source), attempts: snapshot.explore.attempts, ...extra };
}

test("distribution buckets minutes into fixed edges with quantiles and optional groups", () => {
  const { rows } = context();
  const result = buildDistribution({ rows, measure: "cycle", from: T0 - 4 * HOUR, to: T0 + 6 * HOUR, by: "model" });
  assert.equal(result.n, 4);
  assert.equal(result.counts.length, result.edges.length - 1);
  assert.equal(result.counts.reduce((a, b) => a + b, 0), 4);
  assert.deepEqual(result.quantiles, { count: 4, p50: 95, p75: 110, p90: 150, p95: 150, p99: 150 });
  assert.deepEqual(result.groups.map((g) => [g.by, g.n]), [["m1", 3], ["m2", 1]]);
  assert.throws(() => buildDistribution({ rows, measure: "cost", from: 0, to: 1 }), RangeError);
});

test("events list merges, stops, CI failures and policy hash changes in time order", () => {
  const withGates = [
    ...items,
    item("p1", 0, null, { gate: { policyHash: "a".repeat(64), ranAt: at(10) } }),
    item("p2", 0, null, { gate: { policyHash: "a".repeat(64), ranAt: at(20) } }),
    item("p3", 0, null, { gate: { policyHash: "b".repeat(64), ranAt: at(200) } }),
  ];
  const { rows } = context(T0 + 6 * HOUR, withGates);
  const { events } = buildEvents({ rows, items: withGates, from: T0, to: T0 + 6 * HOUR });
  assert.deepEqual(events.map((e) => e.kind), ["merge", "merge", "ci", "merge", "stop", "policy"]);
  assert.deepEqual(events.map((e) => e.at), [...events.map((e) => e.at)].sort((a, b) => a - b));
  assert.equal(events.at(-1).from, "a".repeat(12));
  assert.equal(events.at(-1).to, "b".repeat(12));
  assert.deepEqual(
    buildEvents({ rows, items: withGates, from: T0, to: T0 + 6 * HOUR, kinds: "ci,stop" }).events.map((e) => e.kind),
    ["ci", "stop"],
  );
  assert.throws(() => buildEvents({ rows, items, from: 0, to: 1, kinds: "deploy" }), RangeError);
});

test("task list rows are lightweight while the detail keeps the full record and its verdict", () => {
  const active = item("t9", 100, null, {
    model: "m1",
    kind: "change",
    history: [stage(100, "none", "created", "add"), stage(110, "created", "in-progress")],
    activeRun: { kind: "gate", pid: 42, token: "secret-token", startedAt: at(200) },
  });
  const { rows, attempts } = context(T0 + 6 * HOUR, [...items, active]);
  const list = buildTasksList({ rows, attempts, sort: "createdAt:asc" });
  assert.equal(list.total, rows.length);
  const row = list.items.find((r) => r.id === "t9");
  assert.deepEqual(Object.keys(row).sort(), [
    "active", "activeRun", "at", "ci", "createdAt", "failures", "gateLabels", "id", "inWindow", "kind", "mergedAt", "minutes",
    "model", "owner", "parentPr", "pr", "prMinutes", "stage", "stageMinutes", "title", "titleJa", "totalMinutes",
  ]);
  assert.equal(row.inWindow, false);
  assert.equal(list.items.find((r) => r.id === "t1").inWindow, true);
  assert.deepEqual(row.activeRun, { kind: "gate", startedAt: T0 + 200 * MIN });
  assert.equal(row.createdAt, T0 + 100 * MIN);
  assert.equal(typeof row.stageMinutes, "number");
  assert.ok(JSON.stringify(list).length * 2 < JSON.stringify(rows).length);
  assert.doesNotMatch(JSON.stringify(list), /description|secret-token|history/);

  const detail = buildTaskDetail({
    row: rows.find((r) => r.id === "t1"),
    verdicts: [
      { prRef: "work:t1", decision: "fail", verifierId: "v", summary: "old", recordedAt: at(10), liveEvidence: ["big"] },
      { prRef: "work:t1", decision: "pass", verifierId: "v", summary: "ok", recordedAt: at(20), liveEvidence: ["big"] },
      { prRef: "work:other", decision: "pass", recordedAt: at(30) },
    ],
  });
  assert.match(detail.description, /t1 description/);
  assert.equal(detail.verdict.decision, "pass");
  assert.equal(detail.verdicts.length, 2);
  assert.equal(detail.verdict.liveEvidence, undefined);
  assert.ok(Array.isArray(detail.history));
  assert.ok(detail.stageDurations.length > 0);
  assert.equal(buildTaskDetail({ row: undefined }), null);
  assert.equal(buildTaskDetail({ row: rows.find((r) => r.id === "t2"), verdicts: null }).verdict, null);
});

test("task list filters, sorts and pages with an opaque cursor", () => {
  const { rows, attempts } = context();
  const merged = buildTasksList({ rows, attempts, filters: { stage: "merged", model: "m1" }, sort: "minutes:desc", limit: 1 });
  assert.equal(merged.total, 3);
  assert.deepEqual(merged.items.map((r) => r.id), ["t1"]);
  assert.equal(merged.nextCursor, "1");
  const next = buildTasksList({ rows, attempts, filters: { stage: "merged", model: "m1" }, sort: "minutes:desc", limit: 1, cursor: merged.nextCursor });
  assert.deepEqual(next.items.map((r) => r.id), ["t0"]);
  assert.equal(buildTasksList({ rows, attempts, filters: { q: "T4" } }).items[0].id, "t4");
  assert.equal(buildTasksList({ rows, attempts, target: "attempts" }).total, 4);
  assert.equal(buildTasksList({ rows, attempts, target: "attempts", filters: { passed: "false" } }).total, 1);
  assert.throws(() => buildTasksList({ rows, sort: "description:asc" }), RangeError);
  assert.throws(() => buildTasksList({ rows, cursor: "abc" }), RangeError);
  assert.throws(() => buildTasksList({ rows, limit: 0 }), RangeError);
});

test("live counts the current stages and the oldest wait without using the viewport range", () => {
  const active = [
    item("a1", 0, null, { stage: "review-passed", activeRun: { kind: "gate", startedAt: at(1) }, history: [stage(60, "checks-passed", "review-passed")] }),
    item("a2", 0, null, { history: [stage(300, "created", "in-progress")] }),
  ];
  const now = T0 + 24 * HOUR;
  const { rows } = context(now, active);
  const live = buildLive({ rows, staleMinutes: 1200, now });
  assert.equal(live.active, 2);
  assert.equal(live.activeRun, 1);
  assert.equal(live.stale, 1);
  assert.deepEqual(live.stages.map((s) => [s.stage, s.count, s.oldestId]), [["in-progress", 1, "a2"], ["review-passed", 1, "a1"]]);
  assert.equal(live.stages[1].oldestMinutes, 23 * 60);
  assert.equal(live.attention.stale, 1);
  assert.equal(live.attention.items[0].id, "a1");
});

test("SLO uses a fixed trailing window and ignores merges outside it", () => {
  const now = T0 + 30 * 24 * HOUR;
  const row = (daysAgo, ci) => ({ mergedAt: new Date(now - daysAgo * 24 * HOUR).toISOString(), ci });
  const rows = [
    ...Array.from({ length: 98 }, () => row(1, "success")),
    row(2, "failure"),
    row(3, "failure"),
    row(3, "pending"),
    row(8, "failure"),
    row(40, "failure"),
  ];
  const slo = buildSlo({ rows, windowDays: 7, target: 99, now });
  assert.deepEqual(
    { ...slo, range: undefined },
    { target: 99, windowDays: 7, range: undefined, merged: 101, pending: 1, completed: 100, failed: 2, successRate: 98, allowed: 1, remaining: -1, burnRate: 2 },
  );
  const wide = buildSlo({ rows, windowDays: 30, target: 99, now });
  assert.equal(wide.failed, 3);
  assert.equal(buildSlo({ rows: [], now }).successRate, null);
  assert.equal(buildSlo({ rows: [], now }).burnRate, null);
  assert.throws(() => buildSlo({ rows, windowDays: 0, now }), RangeError);
  assert.throws(() => buildSlo({ rows, target: 101, now }), RangeError);
});

test("meta lists the supported steps and the shared metrics catalog", () => {
  const meta = buildMeta({ repo: "example/project", syncedAt: "x", warnings: ["w"], limits: { maxBuckets: 5 } });
  assert.equal(meta.apiVersion, 2);
  assert.equal(meta.tz, "Asia/Tokyo");
  assert.deepEqual(meta.steps.slice(0, 3), ["1m", "5m", "15m"]);
  assert.ok(meta.metrics.some((m) => m.id === "cycle.p95"));
});

async function fixture(t, { prRows, runRows, allRows, workRows, sampleRows, now = Date.now(), swr, prometheus = false, prometheusRefresh = prometheus, hold = false } = {}) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "dashboard-v2-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await mkdir(repo);
  execFileSync("git", ["init", "--quiet"], { cwd: repo });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/example/project.git"], { cwd: repo });
  const key = createHash("sha256").update(await realpath(join(repo, ".git"))).digest("hex").slice(0, 12);
  const evidence = join(root, "repos", key, "evidence");
  await mkdir(evidence, { recursive: true });
  const iso = (minutesAgo) => new Date(now - minutesAgo * MIN).toISOString();
  const landed = (id, number, created, merged) => ({
    id,
    title: id + " title",
    contract: "long description ".repeat(60),
    createdAt: iso(created),
    updatedAt: iso(merged),
    stage: "merged",
    pr: number,
    model: "m1",
    kind: "change",
    failedVerdicts: 0,
    landing: { prNumber: number, mergedAt: iso(merged), mergeCommitSha: "sha" + number },
    history: [
      { at: iso(created), from: "none", to: "created", cause: "add" },
      { at: iso(created - 10), from: "created", to: "in-progress", cause: "observed" },
      { at: iso(merged + 30), from: "in-progress", to: "review-passed", cause: "verdict" },
      { at: iso(merged), from: "review-passed", to: "merged", cause: "land" },
    ],
  });
  const work = workRows ?? [
    landed("task-1", 11, 180, 120),
    landed("task-2", 12, 150, 90),
    {
      id: "task-3",
      title: "Active task",
      contract: "still working",
      createdAt: iso(300),
      updatedAt: iso(200),
      stage: "in-progress",
      model: "m2",
      kind: "bug",
      failedVerdicts: 1,
      activeRun: { kind: "gate", pid: 1, token: "secret-token", startedAt: iso(5) },
      history: [{ at: iso(200), from: "created", to: "in-progress", cause: "observed" }],
    },
  ];
  await writeFile(join(evidence, "work.json"), JSON.stringify({ items: work }));
  await writeFile(
    join(evidence, "verdicts.json"),
    JSON.stringify([{ prRef: "work:task-1", decision: "pass", verifierId: "r", summary: "fine", recordedAt: iso(125), liveEvidence: ["x"] }]),
  );
  if (sampleRows) {
    await mkdir(join(root, "economics"), { recursive: true });
    await writeFile(join(root, "economics", key + ".jsonl"), sampleRows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  }
  const merged = prRows ?? [
    { number: 11, title: "one", createdAt: iso(170), mergedAt: iso(120), mergeCommit: { oid: "sha11" } },
    { number: 12, title: "two", createdAt: iso(140), mergedAt: iso(90), mergeCommit: { oid: "sha12" } },
  ];
  const ciRuns = runRows ?? [
    { workflowName: "CI", headSha: "sha11", conclusion: "success", status: "completed", createdAt: iso(119), updatedAt: iso(118) },
    { workflowName: "CI", headSha: "sha12", conclusion: "failure", status: "completed", createdAt: iso(89), updatedAt: iso(88) },
  ];
  const data = join(root, "gh-data");
  await mkdir(data);
  if (hold) await writeFile(join(data, "hold"), "");
  await writeFile(join(data, "merged.json"), JSON.stringify(merged));
  await writeFile(join(data, "all.json"), JSON.stringify(allRows ?? merged));
  await writeFile(join(data, "main.json"), JSON.stringify(ciRuns));
  const log = join(root, "gh.log");
  await writeFile(join(root, "gh"), `#!/bin/sh
printf '%s\\n' "$*" >> "$GH_FIXTURE_LOG"
while [ -f "$GH_FIXTURE_DATA/hold" ]; do sleep 0.02; done
cat "$GH_FIXTURE_DATA/$( [ "$1" = run ] && echo main || echo $4 ).json"
`, { mode: 0o700 });
  const collect = await collector(repo, {
    PATH: root + ":" + process.env.PATH,
    GH_FIXTURE_LOG: log,
    ...(swr ? { VEGA_SWR: swr } : {}),
    GH_FIXTURE_DATA: data,
    SVEGA_CACHE_DIR: root,
    VEGA_TRANSLATE: "0",
    ...(prometheusRefresh ? { VEGA_PROMETHEUS: "1" } : {}),
  });
  const server = dashboard(collect, { prometheus });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const calls = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  return { base, now, evidence, work, calls, root, collect, log, key };
}

test("v2 endpoints serve a lightweight list, a full detail and a fixed window SLO from one collector", async (t) => {
  const { base, now, evidence } = await fixture(t);
  const window = "?from=" + (now - 6 * HOUR) + "&to=" + (now - MIN);
  const get = async (path) => {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const meta = await get("/api/v2/meta");
  assert.equal(meta.repo, "example/project");
  assert.ok(meta.metrics.length > 10);

  const tasks = await get("/api/v2/tasks" + window + "&sort=createdAt:asc");
  assert.deepEqual(tasks.items.map((r) => r.id), ["task-3", "task-1", "task-2"]);
  const raw = await (await fetch(base + "/api/overview" + window)).text();
  const light = JSON.stringify(tasks);
  assert.ok(light.length < raw.length / 2, light.length + " vs " + raw.length);
  assert.doesNotMatch(light, /long description|secret-token/);
  assert.equal(tasks.items[0].activeRun.kind, "gate");
  assert.equal(tasks.items[1].ci, "success");
  assert.equal(tasks.items[2].ci, "failure");

  const detail = await get("/api/v2/tasks/task-1" + window);
  assert.match(detail.description, /long description/);
  assert.equal(detail.history.length, 4);
  assert.equal(detail.stageMinutes, null);
  assert.equal(detail.totalMinutes, detail.minutes);
  assert.equal(detail.totalMinutes, tasks.items[1].totalMinutes);
  const activeDetail = await get("/api/v2/tasks/task-3" + window);
  assert.ok(activeDetail.totalMinutes >= activeDetail.stageMinutes);
  assert.equal(activeDetail.totalMinutes, tasks.items[0].totalMinutes);
  assert.equal(activeDetail.stageMinutes, tasks.items[0].stageMinutes);
  assert.equal(detail.verdict.decision, "pass");
  assert.equal(detail.verdict.liveEvidence, undefined);
  const older = await get("/api/v2/tasks/task-3?from=" + (now - 30 * MIN) + "&to=" + (now - MIN));
  assert.equal(older.id, "task-3");
  assert.equal((await fetch(base + "/api/v2/tasks/nope" + window)).status, 404);

  const slo = await get("/api/v2/slo?windowDays=7&target=99");
  assert.equal(slo.completed, 2);
  assert.equal(slo.failed, 1);
  assert.equal(slo.successRate, 50);
  assert.equal(slo.remaining, -1);
  const narrow = await get("/api/v2/slo?minutes=10&windowDays=7");
  assert.equal(narrow.completed, 2);

  const series = await get("/api/v2/series" + window + "&measures=throughput,cycle.p50&by=model");
  assert.equal(series.series.find((s) => s.measure === "throughput").values.reduce((a, b) => a + b, 0), 2);
  const flow = await get("/api/v2/flow" + window);
  assert.equal(flow.departures.reduce((a, b) => a + b, 0), 2);
  assert.ok(flow.dwell["review-passed"].count >= 2);
  const events = await get("/api/v2/events" + window);
  assert.deepEqual(events.events.map((e) => e.kind), ["merge", "merge", "ci"]);
  const distribution = await get("/api/v2/distribution" + window + "&measure=cycle");
  assert.equal(distribution.n, 2);
  const live = await get("/api/v2/live");
  assert.equal(live.active, 1);
  assert.equal(live.activeRun, 1);

  await rm(join(evidence, "verdicts.json"));
  assert.equal((await get("/api/v2/tasks/task-1" + window)).verdict, null);

  for (const bad of [
    "/api/v2/series" + window + "&step=2m",
    "/api/v2/series" + window + "&measures=cost",
    "/api/v2/tasks" + window + "&sort=contract:asc",
    "/api/v2/series?from=5&to=5",
    "/api/v2/slo?windowDays=0",
    "/api/v2/tasks" + window + "&limit=9999",
  ])
    assert.equal((await fetch(base + bad)).status, 400, bad);
  assert.equal((await fetch(base + "/api/v2/unknown")).status, 404);
  assert.equal((await fetch(base + "/api/v2/series", { method: "POST" })).status, 405);
});

test("v2 model attribution labels harness tags without dropping rows or fallback", async (t) => {
  const now = Date.now();
  const iso = (minutesAgo) => new Date(now - minutesAgo * MIN).toISOString();
  const landed = (id, number, model, created, merged) => ({
    id,
    title: id + " title",
    createdAt: iso(created),
    updatedAt: iso(merged),
    stage: "merged",
    pr: number,
    ...(model === undefined ? {} : { model }),
    kind: "change",
    failedVerdicts: 0,
    landing: { prNumber: number, mergedAt: iso(merged), mergeCommitSha: "sha" + number },
    history: [
      { at: iso(created), from: "none", to: "created", cause: "add" },
      { at: iso(merged), from: "review-passed", to: "merged", cause: "land" },
    ],
  });
  const active = (id, model) => ({
    id,
    title: id + " title",
    createdAt: iso(420),
    updatedAt: iso(30),
    stage: "in-progress",
    model,
    kind: "change",
    failedVerdicts: 0,
    activeRun: { kind: "gate", startedAt: iso(20) },
    history: [{ at: iso(400), from: "created", to: "in-progress", cause: "observed" }],
  });
  const workRows = [
    landed("task-codex-bare", 101, "codex", 400, 380),
    landed("task-devin-bare", 102, " Devin ", 390, 370),
    landed("task-claude-specific", 103, "claude-sonnet-5-5", 380, 360),
    landed("task-gemini-specific", 104, "gemini-2.5-pro", 370, 350),
    landed("task-codex-specific", 105, "gpt-5-codex", 360, 340),
    landed("task-swe-specific", 106, "swe-2-1-high", 350, 330),
    landed("task-sonnet-family", 107, "sonnet", 340, 320),
    landed("task-none", 108, "none", 330, 310),
    landed("task-unknown", 109, "unknown", 320, 300),
    landed("task-missing", 110, undefined, 310, 290),
    active("task-active-claude", "CLAUDE"),
    active("task-active-cursor", "cursor"),
    active("task-active-opencode", "open code"),
    active("task-active-gemini", "Gemini"),
    active("task-active-opus", "opus"),
    active("task-active-build", "build"),
    active("task-active-windsurf", "windsurf"),
    active("task-active-t3", "t3"),
  ];
  const sampleRows = [
    { runId: "task-codex-bare", jobId: "verify", attempt: 1, passed: true, timestamp: iso(379), model: "codex" },
    { runId: "task-claude-specific", jobId: "verify", attempt: 1, passed: true, timestamp: iso(359) },
    { runId: "task-gemini-specific", jobId: "verify", attempt: 1, passed: false, timestamp: iso(349), model: "gemini" },
    { runId: "task-codex-specific", jobId: "verify", attempt: 1, passed: true, timestamp: iso(339), model: "gpt-5-codex" },
    { runId: "task-unknown", jobId: "verify", attempt: 1, passed: false, timestamp: iso(299), model: "unknown" },
  ];
  const { base, evidence, root, key } = await fixture(t, { now, workRows, sampleRows, prRows: [], runRows: [], allRows: [] });
  const get = async (path) => {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const window = "?from=" + (now - 8 * HOUR) + "&to=" + now;
  const series = await get("/api/v2/series" + window + "&measures=throughput,firstPass&by=model");
  const totals = (measure, field) => Object.fromEntries(
    series.series.filter((s) => s.measure === measure).map((s) => [s.by, s[field].reduce((a, b) => a + b, 0)]),
  );
  const expectedMerged = {
    "Codex（モデル不明）": 1,
    "Devin（モデル不明）": 1,
    "gpt-5-codex": 1,
    "claude-sonnet-5-5": 1,
    "gemini-2.5-pro": 1,
    "swe-2-1-high": 1,
    sonnet: 1,
    "モデル未記録": 3,
  };
  assert.deepEqual(totals("throughput", "values"), expectedMerged);
  assert.deepEqual(totals("firstPass", "n"), {
    "Codex（モデル不明）": 1,
    "Gemini（モデル不明）": 1,
    "gpt-5-codex": 1,
    "claude-sonnet-5-5": 1,
    "モデル未記録": 1,
  });

  const distribution = await get("/api/v2/distribution" + window + "&measure=cycle&by=model");
  assert.equal(distribution.n, 10);
  assert.deepEqual(Object.fromEntries(distribution.groups.map((g) => [g.by, g.n])), expectedMerged);

  const tasks = await get("/api/v2/tasks" + window + "&active=true&limit=100");
  assert.equal(tasks.total, 8);
  assert.equal(tasks.items.find((row) => row.id === "task-active-claude")?.model, "Claude（モデル不明）");
  assert.equal(tasks.items.find((row) => row.id === "task-active-cursor")?.model, "Cursor（モデル不明）");
  assert.equal(tasks.items.find((row) => row.id === "task-active-opencode")?.model, "OpenCode（モデル不明）");
  assert.equal(tasks.items.find((row) => row.id === "task-active-gemini")?.model, "Gemini（モデル不明）");
  assert.equal(tasks.items.find((row) => row.id === "task-active-opus")?.model, "opus");
  assert.equal(tasks.items.find((row) => row.id === "task-active-build")?.model, "Build（モデル不明）");
  assert.equal(tasks.items.find((row) => row.id === "task-active-windsurf")?.model, "Windsurf（モデル不明）");
  assert.equal(tasks.items.find((row) => row.id === "task-active-t3")?.model, "T3（モデル不明）");
  const attempts = await get("/api/v2/tasks" + window + "&target=attempts&limit=100");
  assert.equal(attempts.items.find((row) => row.id === "task-claude-specific")?.model, "claude-sonnet-5-5");
  assert.equal(attempts.items.find((row) => row.id === "task-unknown")?.model, "モデル未記録");
  const live = await get("/api/v2/live");
  assert.equal(live.active, 8);
  assert.equal(live.activeRun, 8);
  const storedWork = JSON.parse(await readFile(join(evidence, "work.json"), "utf8")).items;
  assert.equal(storedWork.find((row) => row.id === "task-codex-bare")?.model, "codex");
  assert.match(await readFile(join(root, "economics", key + ".jsonl"), "utf8"), /"model":"codex"/);
});


test("a Prometheus scrape uses the periodically refreshed cache without calling GitHub", async (t) => {
  const { base, calls, root, key, now } = await fixture(t, { prometheus: true });
  const iso = (minutesAgo) => new Date(now - minutesAgo * MIN).toISOString();
  await mkdir(join(root, "economics"), { recursive: true });
  await writeFile(
    join(root, "economics", key + ".jsonl"),
    [
      { runId: "task-1", jobId: "verify", attempt: 1, passed: true, timestamp: iso(130) },
      { runId: "task-2", jobId: "verify", attempt: 1, passed: false, timestamp: iso(100) },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
  for (let i = 0; i < 100 && await calls() < 3; i++) await delay(10);
  assert.equal(await calls(), 3);
  const scrape = async () => {
    const response = await fetch(base + "/metrics");
    assert.equal(response.status, 200);
    return response.text();
  };
  let first = "";
  for (let i = 0; i < 100 && !first.includes('vega_metrics_source_available{source="github"} 1'); i++) {
    first = await scrape();
    await delay(10);
  }
  assert.match(first, /vega_live_work_items 1\n/);
  assert.match(first, /vega_merged_pull_requests\{window="1d"\} 2\n/);
  assert.match(first, /vega_cycle_time_seconds\{percentile="p50",window="1d"\} 3600\n/);
  assert.match(first, /vega_first_pass_rate_percent\{window="1d"\} 50\n/);
  assert.match(first, /vega_ci_success_rate_percent\{window="1d"\} 50\n/);
  assert.match(first, /vega_metrics_source_available\{source="github"\} 1\n/);
  assert.doesNotMatch(first, /task-1|task-2|secret-token/);
  const second = await scrape();
  assert.match(second, /vega_ci_completed\{window="1d"\} 2\n/);
  assert.equal(await calls(), 3);
});


test("the first scheduled Prometheus refresh replaces fresh-looking cached data", async (t) => {
  const fixedNow = Date.UTC(2026, 11, 16);
  mock.timers.enable({ apis: ["setInterval", "Date"], now: fixedNow });
  t.after(() => mock.timers.reset());
  const { base, calls, collect, root } = await fixture(t, {
    prometheus: true,
    now: fixedNow,
    hold: true,
  });
  const data = join(root, "gh-data");
  for (let i = 0; i < 100 && await calls() < 3; i++) await delay(10);
  assert.equal(await calls(), 3);

  mock.timers.tick(1500);
  await rm(join(data, "hold"), { force: true });
  let initialSnapshot = null;
  for (let i = 0; i < 100 && !initialSnapshot?.githubSyncedAt; i++) {
    initialSnapshot = await collect.prometheus();
    if (!initialSnapshot.githubSyncedAt) await delay(10);
  }
  assert.ok(initialSnapshot?.githubSyncedAt, "initial GitHub cache did not sync");
  assert.equal(initialSnapshot.truncatedFeeds.prs, false);
  assert.equal(initialSnapshot.availability.github, true);

  const before = (minutes) => new Date(fixedNow - minutes * MIN).toISOString();
  const capped = Array.from({ length: 1000 }, (_, index) => {
    const mergedMinutes = 1 + Math.floor((index * 28 * 24 * 60) / 1000);
    return {
      number: 4000 + index,
      title: "scheduled cap " + index,
      createdAt: before(mergedMinutes + 30),
      mergedAt: before(mergedMinutes),
      mergeCommit: { oid: "scheduled-cap-sha" + index },
    };
  });
  await writeFile(join(data, "merged.json"), JSON.stringify(capped));

  mock.timers.tick(298500);
  for (let i = 0; i < 100 && await calls() < 6; i++) await delay(10);
  assert.equal(await calls(), 6);
  let cappedSnapshot = null;
  for (let i = 0; i < 100 && !cappedSnapshot?.truncatedFeeds.prs; i++) {
    cappedSnapshot = await collect.prometheus();
    if (!cappedSnapshot.truncatedFeeds.prs) await delay(10);
  }
  assert.ok(cappedSnapshot?.truncatedFeeds.prs, "first scheduled refresh did not fetch the capped feed");
  assert.ok(Date.parse(cappedSnapshot.githubSyncedAt) > Date.parse(initialSnapshot.githubSyncedAt));

  const callsBeforeScrape = await calls();
  const response = await fetch(base + "/metrics");
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.equal(await calls(), callsBeforeScrape);
  assert.match(body, /vega_metrics_source_available\{source="github"\} 0\n/);
  assert.doesNotMatch(body, /vega_merged_pull_requests\{/);
  assert.doesNotMatch(body, /vega_merge_throughput_per_day\{/);
  assert.doesNotMatch(body, /vega_cycle_time_seconds\{/);
  assert.doesNotMatch(body, /vega_ci_(success_rate_percent|completed|failed|pending|unknown)\{/);
});


async function syncedPrometheusBody(collect, base) {
  let syncedAt = null;
  for (let i = 0; i < 100 && !syncedAt; i++) {
    syncedAt = (await collect.prometheus()).githubSyncedAt;
    if (!syncedAt) await delay(10);
  }
  assert.ok(syncedAt, "GitHub cache did not sync");
  const response = await fetch(base + "/metrics");
  assert.equal(response.status, 200);
  return response.text();
}

test("Prometheus omits capped rolling merge, cycle and CI metrics while keeping local inputs", async (t) => {
  const fixedNow = Date.now();
  const before = (minutes) => new Date(fixedNow - minutes * MIN).toISOString();
  const prRows = Array.from({ length: 1000 }, (_, index) => {
    const mergedMinutes = 1 + Math.floor((index * 28 * 24 * 60) / 1000);
    return {
      number: 2000 + index,
      title: "capped " + index,
      createdAt: before(mergedMinutes + 30),
      mergedAt: before(mergedMinutes),
      mergeCommit: { oid: "capped-sha" + index },
    };
  });
  const { base, collect, root, key } = await fixture(t, { prometheus: true, prRows, now: fixedNow });
  await mkdir(join(root, "economics"), { recursive: true });
  await writeFile(
    join(root, "economics", key + ".jsonl"),
    [
      { runId: "task-1", jobId: "verify", attempt: 1, passed: true, timestamp: before(130) },
      { runId: "task-2", jobId: "verify", attempt: 1, passed: false, timestamp: before(100) },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
  const body = await syncedPrometheusBody(collect, base);
  assert.match(body, /vega_metrics_source_available\{source="github"\} 0\n/);
  assert.match(body, /vega_live_work_items 1\n/);
  assert.match(body, /vega_first_pass_rate_percent\{window="1d"\} 50\n/);
  assert.doesNotMatch(body, /vega_merged_pull_requests\{/);
  assert.doesNotMatch(body, /vega_merge_throughput_per_day\{/);
  assert.doesNotMatch(body, /vega_cycle_time_seconds\{/);
  assert.doesNotMatch(body, /vega_ci_(success_rate_percent|completed|failed|pending|unknown)\{/);
});

test("Prometheus keeps complete merge metrics when only CI runs hit the API cap", async (t) => {
  const fixedNow = Date.now();
  const before = (minutes) => new Date(fixedNow - minutes * MIN).toISOString();
  const runRows = Array.from({ length: 1000 }, (_, index) => ({
    workflowName: index === 0 ? "CI" : "Other",
    headSha: "run-cap-sha" + index,
    conclusion: index % 2 ? "failure" : "success",
    status: "completed",
    createdAt: before(index + 1),
    updatedAt: before(index),
  }));
  const { base, collect } = await fixture(t, { prometheus: true, runRows, now: fixedNow });
  const body = await syncedPrometheusBody(collect, base);
  assert.match(body, /vega_metrics_source_available\{source="github"\} 0\n/);
  assert.match(body, /vega_merged_pull_requests\{window="1d"\} 2\n/);
  assert.match(body, /vega_cycle_time_seconds\{percentile="p50",window="1d"\} 3600\n/);
  assert.doesNotMatch(body, /vega_ci_(success_rate_percent|completed|failed|pending|unknown)\{/);
});

test("GET /api/v2/evolution reports GitHub runs that hit the API cap", async (t) => {
  const now = Date.now();
  const truncatedWith = async (count) => {
    const runRows = Array.from({ length: count }, (_, index) => {
      const createdAt = new Date(now - (index + 1) * MIN).toISOString();
      return { workflowName: "CI", headSha: "sha" + index, conclusion: "success", status: "completed", createdAt, updatedAt: createdAt };
    });
    const { base } = await fixture(t, { runRows, now });
    const { normalization, pyramid } = await (await fetch(base + "/api/v2/evolution?days=7")).json();
    return [normalization.githubRunsTruncated, pyramid.summary.productionBreakdown.githubRunsTruncated];
  };
  assert.deepEqual(await truncatedWith(1000), [true, true]);
  assert.deepEqual(await truncatedWith(999), [false, false]);
});

test("Prometheus ignores truncation of the unrelated all-state PR backfill", async (t) => {
  const fixedNow = Date.now();
  const allRows = Array.from({ length: 1000 }, (_, index) => ({
    number: 3000 + index,
    state: "OPEN",
    createdAt: new Date(fixedNow - (index + 1) * MIN).toISOString(),
    mergedAt: null,
  }));
  const { base, collect } = await fixture(t, { prometheus: true, allRows, now: fixedNow });
  const body = await syncedPrometheusBody(collect, base);
  assert.match(body, /vega_metrics_source_available\{source="github"\} 1\n/);
  assert.match(body, /vega_merged_pull_requests\{window="1d"\} 2\n/);
  assert.match(body, /vega_ci_success_rate_percent\{window="1d"\} 50\n/);
});

test("a narrow historical GitHub cache is not used as current Prometheus data", async (t) => {
  const { base, calls, now } = await fixture(t, { prometheus: true, prometheusRefresh: false });
  const overview = await fetch(base + "/api/overview?from=" + (now - 3 * 86_400_000) + "&to=" + (now - 2 * 86_400_000));
  assert.equal(overview.status, 200);
  await overview.arrayBuffer();
  assert.equal(await calls(), 3);
  const response = await fetch(base + "/metrics");
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /vega_metrics_source_available\{source="github"\} 0\n/);
  assert.doesNotMatch(body, /vega_ci_success_rate_percent\{/);
  assert.equal(await calls(), 3);
});

test("Prometheus uses cached GitHub data just before ten minutes and excludes it at ten minutes", async (t) => {
  const fixedNow = Date.UTC(2026, 11, 16);
  mock.timers.enable({ apis: ["Date"], now: fixedNow });
  t.after(() => mock.timers.reset());
  const { base, collect } = await fixture(t, { prometheus: true, prometheusRefresh: false, now: fixedNow });
  await collect(30);
  const initial = await collect.prometheus();
  assert.equal(Date.parse(initial.githubSyncedAt), fixedNow);
  assert.equal(initial.availability.github, true);
  const scrape = async () => {
    const response = await fetch(base + "/metrics");
    assert.equal(response.status, 200);
    return response.text();
  };

  mock.timers.tick(599_999);
  const before = await scrape();
  assert.match(before, /vega_metrics_source_available\{source="github"\} 1\n/);
  assert.match(before, /vega_ci_success_rate_percent\{window="1d"\} 50\n/);

  mock.timers.tick(1);
  const boundary = await scrape();
  assert.match(boundary, /vega_metrics_source_available\{source="github"\} 0\n/);
  assert.doesNotMatch(boundary, /vega_ci_success_rate_percent\{/);
});

test("ETag turns an unchanged request into 304 and any data change into a fresh 200", async (t) => {
  const { base, now, evidence, work } = await fixture(t);
  const url = base + "/api/v2/series?from=" + (now - 6 * HOUR) + "&to=" + (now - MIN) + "&measures=throughput";
  const first = await fetch(url);
  assert.equal(first.status, 200);
  const tag = first.headers.get("etag");
  assert.match(tag, /^"[0-9a-f]{24}"$/);
  assert.equal(first.headers.get("cache-control"), "private, no-cache");
  await first.arrayBuffer();

  const same = await fetch(url, { headers: { "If-None-Match": tag } });
  assert.equal(same.status, 304);
  assert.equal(await same.text(), "");
  assert.equal(same.headers.get("etag"), tag);
  assert.equal((await fetch(url, { headers: { "If-None-Match": 'W/"nope", ' + tag } })).status, 304);
  assert.equal((await fetch(url, { headers: { "If-None-Match": '"stale"' } })).status, 200);

  const other = await fetch(url + "&by=model", { headers: { "If-None-Match": tag } });
  assert.equal(other.status, 200);
  assert.notEqual(other.headers.get("etag"), tag);
  await other.arrayBuffer();

  await writeFile(join(evidence, "work.json"), JSON.stringify({ items: work.slice(0, 2) }) + "\n");
  const changed = await fetch(url, { headers: { "If-None-Match": tag } });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get("etag"), tag);
  await changed.arrayBuffer();
});

test("a fresh complete cached GitHub window serves sub-ranges without running gh again", async (t) => {
  const { base, now, calls } = await fixture(t);
  const get = async (path) => {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    await response.arrayBuffer();
  };
  await get("/api/overview?days=30");
  assert.equal(await calls(), 3);
  await get("/api/overview?days=7");
  await get("/api/v2/series?from=" + (now - 6 * HOUR) + "&to=" + (now - MIN));
  await get("/api/overview?days=30");
  assert.equal(await calls(), 3);
  await get("/api/overview?days=7&force=1");
  assert.equal(await calls(), 6);
});

test("a truncated GitHub window is never reused for a narrower request", async (t) => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({ number: 1000 + i, title: "x", createdAt: new Date().toISOString(), mergedAt: null }));
  const { base, calls } = await fixture(t, { prRows: rows });
  const get = async (path) => {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    await response.arrayBuffer();
  };
  await get("/api/overview?days=30");
  assert.equal(await calls(), 3);
  await get("/api/overview?days=7");
  assert.equal(await calls(), 6);
});

test("a histogram counts values past the last edge only in overflow", () => {
  const rows = [10, 43_199, 43_200, 90_000].map((minutes, i) => ({
    id: "d" + i,
    minutes,
    mergedAt: T0 + 10 * MIN,
  }));
  const result = buildDistribution({ rows, measure: "cycle", from: T0, to: T0 + HOUR });
  assert.equal(result.n, 4);
  assert.equal(result.overflow, 2);
  assert.equal(result.counts.at(-1), 1);
  assert.equal(result.counts.reduce((a, b) => a + b, 0) + result.overflow, result.n);
});

test("task detail closes a stopped task's last stage at the stop time", () => {
  const { rows } = context();
  const row = rows.find((r) => r.id === "t4");
  assert.equal(row.stop.at, at(150));
  const detail = buildTaskDetail({ row });
  const working = detail.stageDurations.filter((d) => d.stage === "in-progress");
  assert.deepEqual(working.map((d) => d.minutes), [60]);
  assert.equal(detail.stageDurations.at(-1).stage, "stopped");
});

test("meta names the timezone that tzOffsetMin selects", async (t) => {
  assert.equal(tzLabel(540), "Asia/Tokyo");
  assert.equal(tzLabel(0), "UTC");
  assert.equal(tzLabel(-480), "UTC-08:00");
  assert.equal(tzLabel(330), "UTC+05:30");
  const { base } = await fixture(t);
  const meta = async (query = "") => (await fetch(base + "/api/v2/meta" + query)).json();
  assert.deepEqual(
    await Promise.all([meta(), meta("?tzOffsetMin=0"), meta("?tzOffsetMin=-300")]).then((all) =>
      all.map(({ tz, tzOffsetMs }) => [tz, tzOffsetMs]),
    ),
    [["Asia/Tokyo", 9 * HOUR], ["UTC", 0], ["UTC-05:00", -5 * HOUR]],
  );
});

test("a finished background translation changes the ETag of a fixed range", async (t) => {
  const { base, now, root } = await fixture(t);
  const url = base + "/api/v2/series?from=" + (now - 6 * HOUR) + "&to=" + (now - MIN);
  const first = await fetch(url);
  const tag = first.headers.get("etag");
  await first.arrayBuffer();
  assert.equal((await fetch(url, { headers: { "If-None-Match": tag } })).status, 304);
  await mkdir(join(root, "translations"), { recursive: true });
  await writeFile(join(root, "translations", "ja-v1.jsonl"), JSON.stringify(["hash", "訳"]) + "\n");
  const changed = await fetch(url, { headers: { "If-None-Match": tag } });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get("etag"), tag);
  await changed.arrayBuffer();
});

test("relative ranges inside one minute share a build while fixed ranges do not", async (t) => {
  const { collect, now } = await fixture(t);
  const base = Math.floor(now / MIN) * MIN + 1000;
  const load = async (to, relative) =>
    (await collect.v2({ from: to - 24 * HOUR, to }, 60, false, { relative })).load();
  const first = await load(base, true);
  assert.equal(await load(base + 2000, true), first);
  assert.notEqual(await load(base + MIN, true), first);
  assert.notEqual(await load(base + 2000, false), first);
});

test("saved CI workflow and branch drive the GitHub sync", async (t) => {
  const { base, log, now } = await fixture(t);
  const url = base + "/api/v2/series?from=" + (now - 6 * HOUR) + "&to=" + (now - MIN);
  await (await fetch(url)).arrayBuffer();
  assert.match(await readFile(log, "utf8"), /run list --branch main /);
  const saved = await fetch(base + "/api/v2/repo-settings", {
    method: "POST",
    headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ ciBranch: "release" }),
  });
  assert.equal(saved.status, 200);
  await (await fetch(url)).arrayBuffer();
  assert.match(await readFile(log, "utf8"), /run list --branch release /);
});

test("switching ranges reads each unchanged dataset file once", async (t) => {
  const { base, evidence, work, root, calls } = await fixture(t);
  const read = t.mock.method(fs, "readFile");
  syncBuiltinESMExports();
  try {
    const get = async (path) => {
      const response = await fetch(base + "/api/v2/" + path);
      assert.equal(response.status, 200);
      return response.json();
    };
    const reads = () => read.mock.calls.map(({ arguments: [file] }) => file)
      .filter((file) => file.startsWith(root) && !file.endsWith("gh.log") && !file.endsWith("dashboard-settings.json"));
    const first = await get("tasks/task-1?days=1");
    assert.equal(first.verdict.decision, "pass");
    const initial = reads();
    assert.equal(initial.length, 4);
    assert.ok(initial.includes(join(evidence, "work.json")));
    for (const path of ["live", "slo", "series?minutes=60", "flow?days=7", "tasks?days=30", "tasks/task-1?days=7"])
      await get(path);
    assert.deepEqual(reads(), initial);
    assert.equal(await calls(), 3);
    work[0].title = "Updated task";
    await writeFile(join(evidence, "work.json"), JSON.stringify({ items: work }));
    assert.equal((await get("tasks/task-1?days=7")).title, "Updated task");
    assert.equal(reads().length, initial.length * 2);
  } finally {
    read.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a narrow snapshot serves wider requests while one background sync is blocked", async (t) => {
  const { base, root, calls } = await fixture(t);
  const get = async (query) => {
    const response = await fetch(base + "/api/v2/slo?" + query, { signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await get("windowDays=1&force=1")).completed, 2);
  const hold = join(root, "gh-data", "hold");
  await writeFile(hold, "");
  await writeFile(join(root, "gh-data", "main.json"), "[]");
  try {
    for (let i = 0; i < 2; i++)
      assert.equal((await get("windowDays=30")).completed, 2);
    for (let i = 0; i < 100 && await calls() < 6; i++) await delay(10);
    assert.equal(await calls(), 6);
  } finally {
    await rm(hold);
  }
  for (let i = 0; i < 100; i++) {
    if ((await get("windowDays=30")).completed === 0) break;
    await delay(10);
  }
  assert.equal((await get("windowDays=30")).completed, 0);
  assert.equal(await calls(), 6);
});

test("cold SWR serves local data, then covers all presets with one GitHub sync", async (t) => {
  const { base, root, calls } = await fixture(t, { swr: "1" });
  const hold = join(root, "gh-data", "hold");
  const get = async (path) => {
    const response = await fetch(base + "/api/v2/" + path, { signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200);
    return response.json();
  };
  await writeFile(hold, "");
  try {
    await get("series?minutes=15");
    assert.equal((await get("slo")).completed, 0);
    assert.equal((await get("meta")).syncedAt, null);
  } finally {
    await rm(hold);
  }
  for (let i = 0; i < 100 && !(await get("meta")).syncedAt; i++) await delay(10);
  assert.equal((await get("slo")).completed, 2);
  for (const minutes of [15, 60, 360, 1440, 10080, 43200])
    await get("series?minutes=" + minutes);
  assert.equal(await calls(), 3);
});

test("v2 flow snapshots use exact partial and timezone-aligned boundaries with carry-in", async (t) => {
  const { base, now } = await fixture(t, { now: Date.UTC(2026, 11, 16, 8) });
  const from = now - 240 * MIN;
  const to = now - 89 * MIN;
  const url = base + "/api/v2/flow?from=" + from + "&to=" + to + "&tzOffsetMin=30";
  assert.equal((await (await fetch(url)).json()).statusSeries, undefined);
  for (const step of ["auto", "15m", "1h"]) {
    const response = await fetch(url + "&statusSeries=1&step=" + step);
    assert.equal(response.status, 200);
    const { buckets, statusSeries } = await response.json();
    assert.ok(buckets.at(-1).partial || step === "auto");
    if (step === "1h") assert.deepEqual(buckets[0], { start: from, end: from + 30 * MIN, partial: true });
    assert.deepEqual(statusSeries.map((point) => Date.parse(point.at)), [from, ...buckets.map((bucket) => bucket.end)]);
    for (const point of statusSeries) {
      const at = Date.parse(point.at);
      assert.equal(point.created, Number(at <= now - 200 * MIN) + Number(at > now - 180 * MIN && at <= now - 170 * MIN) + Number(at > now - 150 * MIN && at <= now - 140 * MIN));
      assert.equal(point.total, 1 + Number(at > now - 180 * MIN) + Number(at > now - 150 * MIN));
      assert.equal(point.merged, Number(at > now - 120 * MIN) + Number(at > now - 90 * MIN));
    }
  }
});

test("task durations share an observation time and sort numerically with unknown values last", () => {
  const { rows } = context(T0 + 360 * MIN, [
    item("t9", 100, null, { history: [
      stage(110, "created", "in-progress"),
      stage(130, "in-progress", "checks-passed"),
      stage(150, "checks-passed", "in-progress"),
      stage(210, "in-progress", "in-progress"),
    ] }),
    item("t4", 30, null, { stage: "stopped", updatedAt: at(250), history: [
      stage(90, "in-progress", "stopped"),
      stage(150, "stopped", "stopped"),
    ] }),
    item("t5", 30, null, { stage: "stopped", stop: { reason: "operator-hold", at: at(30) } }),
    item("t1", -120, 30),
    item("t6", 100, null, { createdAt: null, history: [stage(350, "created", "in-progress")] }),
    item("t7", 361, null),
  ]);
  const values = { t9: [210, 260], t4: [null, 60], t5: [null, 0], t1: [null, 150], t6: [10, null], t7: [null, null] };
  for (const direction of ["asc", "desc"]) {
    const listed = buildTasksList({ rows, sort: "totalMinutes:" + direction }).items.filter(({ id }) => id in values);
    const known = direction === "asc" ? ["t5", "t4", "t1", "t9"] : ["t9", "t1", "t4", "t5"];
    assert.deepEqual(listed.slice(0, 4).map(({ id }) => id), known);
    for (const row of listed) {
      const detail = buildTaskDetail({ row: rows.find(({ id }) => id === row.id) });
      assert.deepEqual([row.stageMinutes, row.totalMinutes], values[row.id]);
      assert.deepEqual([detail.stageMinutes, detail.totalMinutes], values[row.id]);
    }
  }
  const byStage = buildTasksList({ rows, sort: "stageMinutes:asc" }).items;
  assert.deepEqual(byStage.slice(0, 2).map(({ id }) => id), ["t6", "t9"]);
});
