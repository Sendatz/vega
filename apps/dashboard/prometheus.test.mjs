import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { request } from "node:http";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collector, dashboard } from "./server.mjs";
import { buildPrometheusMetrics, renderPrometheusMetrics } from "./prometheus.mjs";

const MINUTE = 60_000;
const now = Date.parse("2026-12-16T00:00:00Z");
const iso = (minutesAgo) => new Date(now - minutesAgo * MINUTE).toISOString();

function fixtureInput() {
  const items = [
    {
      id: "task-merged",
      title: "Private merged title",
      createdAt: iso(180),
      updatedAt: iso(60),
      stage: "merged",
      pr: 8,
      landing: { prNumber: 8, mergedAt: iso(60), mergeCommitSha: "sha-8" },
    },
    {
      id: "task-open",
      title: "Private open title",
      createdAt: iso(2000),
      updatedAt: iso(1500),
      stage: "in-progress",
      activeRun: { kind: "verify", startedAt: iso(20) },
      history: [{ at: iso(1500), from: "created", to: "in-progress", cause: "observed" }],
    },
  ];
  return {
    records: items,
    samples: [
      { runId: "task-merged", jobId: "test", attempt: 1, passed: true, timestamp: iso(90) },
      { runId: "task-other", jobId: "test", attempt: 1, passed: false, timestamp: iso(80) },
    ],
    prs: [{ number: 8, createdAt: iso(100), mergedAt: iso(60), mergeCommit: { oid: "sha-8" } }],
    runs: [{ workflowName: "CI", headSha: "sha-8", conclusion: "success", status: "completed", createdAt: iso(59), updatedAt: iso(58) }],
    now,
    staleMinutes: 1440,
    availability: { tasks: true, reviews: true, github: true },
    githubSyncedAt: iso(5),
  };
}

function fixtureMetrics() {
  return buildPrometheusMetrics(fixtureInput());
}

test("Prometheus text exports bounded aggregate gauges with units, windows and no private identifiers", () => {
  const body = renderPrometheusMetrics(fixtureMetrics());
  assert.match(body, /# TYPE vega_live_work_items gauge/);
  assert.match(body, /vega_live_work_items 1\n/);
  assert.match(body, /vega_live_work_items_with_active_run 1\n/);
  assert.match(body, /vega_stale_work_items 1\n/);
  assert.match(body, /vega_stale_threshold_seconds 86400\n/);
  assert.match(body, /vega_merged_pull_requests\{window="1d"\} 1\n/);
  assert.match(body, /vega_merge_throughput_per_day\{window="1d"\} 1\n/);
  assert.match(body, /vega_cycle_time_seconds\{percentile="p50",window="1d"\} 7200\n/);
  assert.match(body, /vega_first_pass_rate_percent\{window="1d"\} 50\n/);
  assert.match(body, /vega_ci_success_rate_percent\{window="1d"\} 100\n/);
  assert.match(body, /vega_ci_completed\{window="1d"\} 1\n/);
  assert.match(body, /vega_metrics_source_available\{source="github"\} 1\n/);
  assert.match(body, /vega_github_sync_timestamp_seconds \d+\n/);
  assert.doesNotMatch(body, /task-merged|task-open|Private|verify/);
  assert.equal((body.match(/window="30d"/g) ?? []).length > 0, true);
});

test("missing inputs expose availability but omit the dependent measurements", () => {
  const body = renderPrometheusMetrics(buildPrometheusMetrics({
    now,
    records: [],
    samples: [],
    prs: null,
    runs: null,
    availability: { tasks: false, reviews: false, github: false },
  }));
  assert.match(body, /vega_metrics_source_available\{source="tasks"\} 0\n/);
  assert.match(body, /vega_metrics_source_available\{source="reviews"\} 0\n/);
  assert.match(body, /vega_metrics_source_available\{source="github"\} 0\n/);
  assert.doesNotMatch(body, /vega_live_work_items/);
  assert.doesNotMatch(body, /vega_merged_pull_requests\{/);
  assert.doesNotMatch(body, /vega_first_pass_rate_percent\{/);
  assert.doesNotMatch(body, /vega_ci_success_rate_percent\{/);
});

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return "http://127.0.0.1:" + server.address().port;
}

test("GET /metrics is opt-in, keeps host validation and serves the snapshot when enabled", async (t) => {
  const collect = async () => ({});
  collect.prometheus = async () => ({
    ...fixtureInput(),
    timingSamples: [{ kind: "test", at: now - 1, durationMs: 125, status: "pass" }],
  });
  const closed = dashboard(collect);
  const closedBase = await listen(t, closed);
  assert.equal((await fetch(closedBase + "/metrics")).status, 404);

  const open = dashboard(collect, { prometheus: true });
  const base = await listen(t, open);
  const response = await fetch(base + "/metrics");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/plain/);
  const body = await response.text();
  assert.match(body, /vega_merged_pull_requests\{window="1d"\} 1/);
  assert.match(body, /vega_timing_duration_seconds\{kind="test",percentile="p50",window="1d"\} 0\.125\n/);
  assert.ok(body.includes("# HELP vega_cycle_time_seconds Rolling-window aggregate ending at the exporter snapshot time. The window label is the lookback length. Cycle time from task creation to merge. The percentile label selects the statistic. p50 is the median. p95 is the 95th percentile. Unit: seconds."));
  for (const [name, copy] of [
    ["vega_ci_completed", "Count of merge-linked CI outcomes that reached success or failure."],
    ["vega_ci_failed", "Count of merge-linked CI outcomes that failed."],
    ["vega_ci_pending", "Count of merge-linked CI outcomes that are still pending."],
    ["vega_ci_unknown", "Count of merge-linked CI outcomes whose result is unknown or missing."],
  ])
    assert.ok(body.includes("# HELP " + name + " Rolling-window aggregate ending at the exporter snapshot time. The window label is the lookback length. " + copy + " Unit: count of merge-linked CI outcomes."));
  const req = request(base + "/metrics", { headers: { host: "example.org" } });
  req.end();
  const [rejected] = await once(req, "response");
  assert.equal(rejected.statusCode, 403);
  rejected.resume();
});

test("Grafana dashboard and scrape example reference the exported scrape contract", async () => {
  const dashboardJson = JSON.parse(await readFile(new URL("./observability/grafana-dashboard.json", import.meta.url), "utf8"));
  assert.equal(dashboardJson.uid, "vega-delivery");
  assert.equal(dashboardJson.__inputs[0].pluginId, "prometheus");
  assert.equal(dashboardJson.title, "Vega デリバリー");
  assert.ok(dashboardJson.panels.some((panel) => panel.title === "進行中の作業"));
  assert.ok(dashboardJson.panels.length >= 6);
  const queries = JSON.stringify(dashboardJson.panels.map((panel) => panel.targets));
  for (const metric of [
    "vega_live_work_items",
    "vega_stale_work_items",
    "vega_metrics_source_available",
    "vega_merged_pull_requests",
    "vega_cycle_time_seconds",
    "vega_first_pass_rate_percent",
    "vega_ci_success_rate_percent",
  ])
    assert.match(queries, new RegExp(metric));
  const scrape = await readFile(new URL("./observability/prometheus-scrape.yml", import.meta.url), "utf8");
  assert.match(scrape, /metrics_path: \/metrics/);
  assert.match(scrape, /127\.0\.0\.1:4310/);
});

test("timing gauges use complete windows, seconds and bounded labels", () => {
  const day = 86_400_000;
  const timingSamples = [
    ...Array.from({ length: 11 }, () => ({
      kind: "test", at: now - day, durationMs: 250, status: "pass", mode: "private-mode",
    })),
    { kind: "test", at: now - 1, durationMs: 1750, status: "fail", taskId: "private-task" },
    { kind: "test", at: now - day - 1, durationMs: 5000, status: "error" },
    { kind: "test", at: now, durationMs: 8000, status: "fail" },
    { kind: "test", at: now - 1, durationMs: -1000, status: "fail" },
    { kind: "gate", at: now - 1, durationMs: 125, status: "error", waitMs: 500 },
    { kind: "ci", at: now - 1, durationMs: 2000, status: "cancelled", runId: 123456 },
    { kind: "ci", at: now - 1, durationMs: 1000, waitMs: 0, status: "fail" },
    { kind: "unknown", at: now - 1, durationMs: 1, status: "pass" },
  ];
  const body = renderPrometheusMetrics(buildPrometheusMetrics({ now, timingSamples }));
  for (const sample of [
    'samples{kind="test",window="1d"} 12',
    'samples{kind="test",window="7d"} 13',
    'failures{kind="test",window="1d"} 1',
    'failures{kind="test",window="7d"} 2',
    'duration_seconds{kind="test",percentile="p50",window="1d"} 0.25',
    'duration_seconds{kind="test",percentile="p95",window="1d"} 1.75',
    'duration_seconds{kind="gate",percentile="p50",window="1d"} 0.125',
    'duration_seconds{kind="ci",percentile="p50",window="1d"} 1.5',
    'samples{kind="wait",window="1d"} 1',
    'failures{kind="wait",window="1d"} 1',
    'duration_seconds{kind="wait",percentile="p95",window="1d"} 0',
  ]) assert.ok(body.includes("vega_timing_" + sample + "\n"), sample);
  assert.doesNotMatch(body, /private-|123456|kind="unknown"/);
  assert.doesNotMatch(renderPrometheusMetrics(buildPrometheusMetrics({
    now, timingSamples: [timingSamples[12]],
  })), /vega_timing_.*window="1d"/);
  assert.doesNotMatch(renderPrometheusMetrics(fixtureMetrics()), /vega_timing_/);
});

test("Grafana charts each 7-day timing series in seconds without filling gaps", async () => {
  const { panels } = JSON.parse(await readFile(new URL("./observability/grafana-dashboard.json", import.meta.url), "utf8"));
  for (const kind of ["test", "gate", "ci", "wait"]) {
    const panel = panels.find(({ targets }) => targets.some(({ expr }) =>
      expr === `vega_timing_duration_seconds{kind="${kind}",window="7d"}`));
    assert.equal(panel?.type, "timeseries", kind);
    assert.equal(panel.fieldConfig.defaults.unit, "s");
    assert.equal(panel.fieldConfig.defaults.custom.spanNulls, false);
    assert.equal(panel.targets[0].legendFormat, "{{percentile}}");
  }
});

function phaseInput() {
  const input = fixtureInput();
  const day = 1440;
  input.records.push({
    id: "task-old", createdAt: iso(20 * day), updatedAt: iso(10 * day), stage: "merged",
    landing: { mergedAt: iso(10 * day) },
  });
  input.records[1].history.push(
    { at: iso(100), from: "in-progress", to: "in-progress", cause: "gate", note: "tsc: TS2322" },
    { at: iso(90), from: "in-progress", to: "in-progress", cause: "verdict" },
  );
  input.samples = [
    { runId: "task-merged", jobId: "test", attempt: 1, passed: true, timestamp: iso(90), costUsd: 3 },
    { runId: "task-open", jobId: "test", attempt: 1, passed: false, timestamp: iso(80), costUsd: 1 },
  ];
  input.economics = {
    executions: [],
    interventions: [{ id: "i1", taskId: "task-open", startedAt: iso(70), endedAt: iso(40) }],
    regressions: [{ taskId: "task-old", detectedAt: iso(9 * day) }],
  };
  input.holds = [{ id: "held" }, { id: "done", resolvedAt: iso(1) }];
  return input;
}

test("Prometheus exports hold, economics and defense gauges from local evidence", () => {
  const body = renderPrometheusMetrics(buildPrometheusMetrics(phaseInput()));
  for (const line of [
    "automation_hold_active 1",
    "active_automation_holds 1",
    'human_intervention_tasks{window="1d"} 1',
    'human_intervention_minutes{window="1d"} 30',
    'human_intervention_rate_percent{window="1d"} 50',
    'regression_mature_tasks{cohort="7d"} 1',
    'regression_rate_percent{cohort="7d"} 100',
    'regression_mature_tasks{cohort="30d"} 0',
    'cost_per_success_usd{window="1d"} 4',
    'failed_retry_cost_usd{window="1d"} 1',
    'shift_left_rate_percent{window="1d"} 50',
    'defense_catches{layer="types",window="1d"} 1',
    'defense_catches{layer="review",window="1d"} 1',
    'metrics_source_available{source="holds"} 1',
    'metrics_source_available{source="executions"} 1',
  ]) assert.ok(body.includes("vega_" + line + "\n"), line);
  assert.doesNotMatch(body, /regression_rate_percent\{cohort="30d"|layer="production"|task-old|held/);
});

test("Prometheus omits unmeasured and unreadable phase gauges instead of reporting zero", () => {
  const phase = /vega_(automation_hold|active_automation|human_intervention|regression_|cost_per|failed_retry|shift_left|defense_)/;
  const missing = renderPrometheusMetrics(buildPrometheusMetrics({
    now,
    economics: {
      executions: [], interventions: [], regressions: [],
      availability: { executions: false, interventions: false, regressions: false },
    },
  }));
  assert.doesNotMatch(missing, phase);
  for (const source of ["holds", "executions", "interventions", "regressions"])
    assert.match(missing, new RegExp(`source="${source}"\\} 0\n`));
  const input = phaseInput();
  input.samples[1].costUsd = undefined;
  input.records[1].history = [];
  input.economics.interventions[0].endedAt = undefined;
  const body = renderPrometheusMetrics(buildPrometheusMetrics(input));
  assert.match(body, /vega_human_intervention_tasks\{window="1d"\} 1\n/);
  assert.doesNotMatch(body, /intervention_minutes|cost_per_success_usd\{|failed_retry_cost_usd\{|shift_left_rate_percent\{/);
});

test("GET /metrics reads holds from local evidence and a warm scrape launches no subprocess", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "prometheus-holds-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  execFileSync("git", ["init", "--quiet", repo]);
  execFileSync("git", ["remote", "add", "origin", "https://github.com/example/project.git"], { cwd: repo });
  const key = createHash("sha256").update(await realpath(join(repo, ".git"))).digest("hex").slice(0, 12);
  const evidence = join(root, "repos", key, "evidence");
  await mkdir(evidence, { recursive: true });
  const collect = await collector(repo, { PATH: process.env.PATH, SVEGA_CACHE_DIR: root, VEGA_OFFLINE: "1", VEGA_TRANSLATE: "0" });
  const base = await listen(t, dashboard(collect, { prometheus: true }));
  const scrape = async () => (await fetch(base + "/metrics")).text();

  const missing = await scrape();
  assert.match(missing, /source="holds"\} 0\n/);
  assert.doesNotMatch(missing, /automation_hold/);

  const holds = join(evidence, "automation", "holds");
  await mkdir(holds, { recursive: true });
  assert.match(await scrape(), /vega_active_automation_holds 0\n/);
  await writeFile(join(holds, "a".repeat(64) + ".json"), JSON.stringify({ reason: "private" }));
  assert.match(await scrape(), /vega_active_automation_holds 1\n/);

  let launches = 0;
  const count = () => launches++;
  subscribe("child_process", count);
  t.after(() => unsubscribe("child_process", count));
  assert.match(await scrape(), /vega_automation_hold_active 1\n/);
  assert.equal(launches, 0);
  const probe = spawn("git", ["--version"], { stdio: "ignore" });
  await once(probe, "close");
  assert.equal(launches, 1);

  await writeFile(join(evidence, "work.json"), JSON.stringify({ items: [] }));
  await writeFile(join(evidence, "interventions.json"), JSON.stringify({ version: 1, items: [] }));
  const fed = await scrape();
  assert.match(fed, /source="interventions"\} 1\n/);
  assert.match(fed, /vega_human_intervention_tasks\{window="1d"\} 0\n/);
  assert.doesNotMatch(fed, /vega_regression_|vega_cost_per_success/);

  await writeFile(join(evidence, "holds.json"), "{broken");
  assert.match(await scrape(), /source="holds"\} 0\n/);
});
