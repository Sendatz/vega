import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collector, dashboard } from "./server.mjs";

const hash = (path) => createHash("sha256").update(path).digest("hex").slice(0, 12);
const iso = (at) => new Date(at).toISOString();

test("timings collector scopes evidence, aggregates completed attempts and refreshes local measurements", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "vega-timings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  await mkdir(checkout);
  execFileSync("git", ["init", "-q", checkout]);
  execFileSync("git", ["-C", checkout, "remote", "add", "origin", "https://github.com/example/vega.git"]);
  const evidence = join(root, "repos", hash(join(checkout, ".git")), "evidence");
  await mkdir(evidence, { recursive: true });
  const task = join(root, "task");
  const foreign = join(root, "foreign");
  const history = Array.from({ length: 846 }, (_, i) => join(root, "history", String(i)));
  await writeFile(join(evidence, "work.json"), JSON.stringify({ items: [
    { id: "task-1", binding: { worktreeRoot: task } },
    { id: "task-2", binding: { worktreeRoot: task } },
    ...history.map((worktreeRoot) => ({ binding: { worktreeRoot } })),
  ] }));
  const now = Date.UTC(2026, 11, 18, 12, 14, 30);
  t.mock.timers.enable({ apis: ["Date"], now });
  const to = now - 1000;
  const from = to - 120_000;
  for (const path of [checkout, task, foreign]) {
    const dir = join(root, "worktrees", "node-ts", hash(path), "evidence");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "gate-log.tsv"), [
      [iso(from), "node-ts", path, "sha", "fail", 400].join("\t"),
      [iso(from), "node-ts", foreign, "sha", "pass", 999].join("\t"),
    ].join("\n") + "\n");
  }
  for (const path of history) {
    const dir = join(root, "worktrees", "node-ts", hash(path), "evidence");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "gate-log.tsv"), [iso(from), "node-ts", path, "sha", "pass", 400].join("\t") + "\n");
  }
  const testLog = join(evidence, "test-timings.jsonl");
  const measurement = (at, durationMs, status = "pass") =>
    JSON.stringify({ timestamp: iso(at), mode: "test", status, durationMs, worktreeId: hash(checkout) }) + "\n";
  await writeFile(testLog, measurement(from, 10) + measurement(from + 1000, 30, "fail") + measurement(to, 99));
  const run = { workflowName: "CI", status: "completed", conclusion: "success",
    createdAt: iso(from - 20_000), startedAt: iso(from - 10_000), updatedAt: iso(from + 1000) };
  await writeFile(join(root, "runs.json"), JSON.stringify([
    { ...run, databaseId: 1, attempt: 1 },
    { ...run, databaseId: 2, attempt: 1 },
    { ...run, databaseId: 2, attempt: 2, conclusion: "failure", startedAt: iso(from) },
    { ...run, databaseId: 3, startedAt: undefined },
    { ...run, databaseId: 4, workflowName: "Other" },
    { ...run, databaseId: 5, attempt: 1 },
    { ...run, databaseId: 5, attempt: 2, status: "in_progress" },
  ]));
  const job = { id: 11, name: "check", status: "completed", conclusion: "success",
    runner_id: 42, created_at: iso(from - 5000), started_at: iso(from - 5000), completed_at: iso(from - 5000) };
  await writeFile(join(root, "jobs.json"), JSON.stringify({ total_count: 14, jobs: [
    { ...job, labels: ["macos-latest"] },
    { ...job, id: 12, labels: ["ubuntu-24.04"], conclusion: "failure", created_at: iso(from - 164_000), started_at: iso(from - 157_000), completed_at: iso(from - 5000) },
    ...[21, 22, 23].map((id) => ({ ...job, id, labels: ["macos-latest"],
      runner_id: 0, runner_name: "", steps: [], conclusion: "cancelled",
      created_at: iso(from - 902_000), started_at: iso(from - 902_000), completed_at: iso(from - 1000) })),
    { ...job, id: 24, labels: ["macos-latest"], created_at: iso(from - 204_000),
      started_at: iso(from - 201_000), completed_at: iso(from - 1000),
      steps: [{ name: "Run npm run check", conclusion: "success", started_at: iso(from - 191_000), completed_at: iso(from - 28_000) }] },
    { ...job, id: 25, labels: ["ubuntu-latest"], runner_id: 0, conclusion: "cancelled",
      steps: [{ name: "Set up job", started_at: job.started_at }], completed_at: iso(from - 2000) },
    { ...job, id: 26, labels: ["macos-latest"], runner_id: 0, created_at: undefined },
    { ...job, id: 27, labels: ["macos-latest"], completed_at: iso(from - 6000) },
    { ...job, id: 28, labels: ["macos-latest"], runner_id: undefined, conclusion: "cancelled" },
    { ...job, id: 13, labels: ["linux"] },
    { ...job, id: 15, name: "formal-models", labels: ["ubuntu-latest"] },
    { ...job, id: 14, labels: ["ubuntu-latest"], conclusion: "skipped" },
  ] }));
  await writeFile(join(root, "gh"), `#!/bin/sh
printf '%s\\n' "$*" >> "$FIXTURE/calls"
if [ "$1" = api ]; then
  case "$2" in
    *runs/2/attempts/2/jobs?per_page=100) cat "$FIXTURE/jobs.json" ;;
    *runs/1[0-8]/attempts/1/jobs?per_page=100) cat "$FIXTURE/jobs.json" ;;
    *) exit 1 ;;
  esac
elif [ "$1" = run ]; then cat "$FIXTURE/runs.json"; else echo '[]'; fi
`, { mode: 0o700 });
  const collect = await collector(checkout, {
    PATH: root + ":" + process.env.PATH, FIXTURE: root, SVEGA_CACHE_DIR: root, VEGA_TRANSLATE: "0", VEGA_SWR: "1",
  });
  const server = dashboard(collect);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const query = `?from=${from}&to=${to}&step=1m&tzOffsetMin=60`;
  const url = base + "/api/v2/timings" + query;
  const res = await fetch(url);
  assert.equal(res.status, 200);
  const tag = res.headers.get("etag");
  const data = await res.json();
  assert.equal(data.distribution, undefined);
  const { distribution } = await (await fetch(url + "&distribution=1")).json();
  assert.equal(distribution.gate.length, 848);
  assert.deepEqual(distribution.test, [
    { at: from, bucket: 0, durationMs: 10, status: "pass", mode: "test" },
    { at: from + 1000, bucket: 0, durationMs: 30, status: "fail", mode: "test" },
  ]);
  assert.deepEqual(distribution.wait.map(({ runId, durationMs }) => [runId, durationMs]), [[1, 10_000]]);
  const flow = await (await fetch(base + "/api/v2/flow" + query)).json();
  assert.deepEqual(data.buckets, flow.buckets);
  assert.equal(data.stepMs, 60_000);
  assert.equal(data.metrics.test.n, 2);
  assert.equal(data.metrics.test.p50, 20);
  assert.equal(data.metrics.test.p95, 30);
  assert.equal(data.metrics.test.failed, 1);
  assert.equal(data.metrics.test.counts.reduce((a, b) => a + b), 2);
  assert.ok(data.metrics.test.values.includes(null));
  assert.equal(data.metrics.gate.n, 848);
  assert.equal(data.metrics.gate.p50, 400);
  assert.equal(data.metrics.ci.n, 2);
  assert.equal(data.metrics.ci.failed, 1);
  assert.equal(data.metrics.wait.n, 1);
  assert.equal(data.metrics.wait.p50, 10_000);
  assert.ok(data.recent.some((row) => row.kind === "gate" && row.taskId === "task-1"));
  assert.equal(data.recent.find((row) => row.runId === 2).waitMs, undefined);
  const jobCalls = () => readFile(join(root, "calls"), "utf8");
  assert.doesNotMatch(await jobCalls(), /^api /m);
  const jobUrl = url + "&jobs=os&batch=fixture&distribution=1";
  const [jobResponse, concurrent] = await Promise.all([fetch(jobUrl), fetch(jobUrl)]);
  const jobs = await jobResponse.json();
  assert.deepEqual(await concurrent.json(), jobs);
  assert.deepEqual(jobs.coverage, {
    total: 3, fetched: 1, pending: 0, failed: 2, partial: 1,
    missing: { macos: 0, ubuntu: 0, windows: 1 },
    missingByMetric: { macosWait: 0, ubuntuWait: 0, windowsWait: 1, macosCheck: 0, ubuntuCheck: 1, windowsCheck: 1 },
    preStartCancelled: { macos: 3, ubuntu: 0, windows: 0 }, source: "available", batchSize: 4,
  });
  assert.deepEqual(jobs.distribution.macosWait.map(({ durationMs, status }) => [durationMs, status]), [
    [0, "pass"], [901_000, "preStartCancelled"], [901_000, "preStartCancelled"], [901_000, "preStartCancelled"], [3000, "pass"],
  ]);
  assert.equal(jobs.coverage.preStartCancelled.macos, 3);
  assert.equal(jobs.metrics.macosCheck.p50, 163_000);
  assert.equal(jobs.distribution.macosCheck[0].status, "pass");
  assert.equal(jobs.metrics.macos.p95, 200_000);
  assert.deepEqual(jobs.distribution.ubuntuWait.map(({ durationMs }) => durationMs), [7000, 0]);
  assert.deepEqual(jobs.distribution.ubuntu.map(({ durationMs }) => durationMs), [152_000, 3000]);
  assert.equal(jobs.metrics.ubuntu.p50, 77_500);
  assert.equal(jobs.metrics.ubuntu.failed, 1);
  assert.deepEqual(jobs.distribution.macos.map(({ at, runId, jobId }) => [at, runId, jobId]), [[from + 1000, 2, 11], [from + 1000, 2, 24]]);
  const firstCalls = (await jobCalls()).match(/^api .+$/gm);
  assert.equal(firstCalls.length, 2);
  assert.ok(firstCalls.some((line) => line === "api repos/example/vega/actions/runs/2/attempts/2/jobs?per_page=100"));
  assert.equal((await fetch(jobUrl, { headers: { "If-None-Match": jobResponse.headers.get("etag") } })).status, 304);
  assert.equal((await fetch(jobUrl.replace("fixture", "retry"))).status, 200);
  assert.deepEqual((await jobCalls()).match(/^api .+$/gm), firstCalls);
  t.mock.timers.tick(31_000);
  await fetch(jobUrl.replace("fixture", "later"));
  assert.equal((await jobCalls()).match(/^api .+$/gm).length, 3);
  t.mock.timers.setTime(now);
  const headers = { "If-None-Match": tag };
  assert.equal((await fetch(url, { headers })).status, 304);
  await appendFile(testLog, measurement(from + 2000, 200, "error"));
  const fresh = await fetch(url, { headers });
  assert.equal(fresh.status, 200);
  assert.equal((await fresh.json()).metrics.test.n, 3);
  const relative = await (await fetch(base + "/api/v2/timings?minutes=10&step=5m&tzOffsetMin=345")).json();
  assert.equal(relative.metrics.test.n, 4);
  assert.equal(relative.stepMs, 300_000);
  assert.equal(relative.buckets[0].end, Date.UTC(2026, 11, 18, 12, 5));
  assert.equal(relative.buckets[0].partial, true);
  const emptyUrl = base + `/api/v2/timings?from=${from - 20_000}&to=${from - 10_000}&step=1m`;
  const empty = await (await fetch(emptyUrl)).json();
  assert.deepEqual(empty.metrics.wait, {
    n: 0, p50: null, p95: null, failed: 0, values: [null], p95Values: [null], counts: [0],
  });
  assert.deepEqual(empty.recent, []);
  await appendFile(testLog, Array.from({ length: 12 }, (_, i) =>
    measurement(from + 3000 + i, 300 + i)).join("") + "{broken}\n");
  const expanded = await (await fetch(url)).json();
  assert.equal(expanded.metrics.test.n, 15);
  assert.equal(expanded.recent.filter((row) => row.kind === "test").length, 10);
  assert.ok(expanded.recent.every((row, i, rows) => i === 0 || rows[i - 1].at >= row.at));
  assert.deepEqual(expanded.warnings, ["一部のテスト計測記録の形式が不正です。"]);
  const prometheus = await collect.prometheus();
  assert.equal(prometheus.timingSamples.filter((row) => row.kind === "test").length, 16);
  assert.equal(prometheus.timingSamples.find((row) => row.runId === 1).waitMs, 10_000);
  const calls = (await readFile(join(root, "calls"), "utf8")).trim().split("\n").filter((line) => !line.startsWith("api "));
  assert.equal(calls.length, 3);
  assert.match(calls.find((line) => line.startsWith("run ")), /startedAt,databaseId,attempt/);

  await writeFile(join(root, "runs.json"), JSON.stringify(Array.from({ length: 9 }, (_, i) =>
    ({ ...run, databaseId: i + 10, attempt: 1, updatedAt: iso(from + i * 10_000) }))));
  for (const [i, count] of [4, 8, 9].entries()) {
    const response = await fetch(url + `&jobs=os&batch=range-${i}` + (i === 0 ? "&force=1" : ""));
    const { coverage, metrics } = await response.json();
    assert.equal(coverage.fetched, count);
    assert.equal(coverage.pending, 9 - count);
    assert.equal(metrics.macos.n, 2 * count);
    assert.equal((await jobCalls()).match(/^api .+$/gm).length, 3 + count);
  }
  const narrow = new URL(url);
  narrow.searchParams.set("to", String(from + 10_000));
  narrow.searchParams.set("jobs", "os");
  narrow.searchParams.set("batch", "narrow");
  const { coverage, metrics } = await (await fetch(narrow)).json();
  assert.equal(coverage.total, 1);
  assert.equal(metrics.ubuntu.n, 2);
  assert.equal((await jobCalls()).match(/^api .+$/gm).length, 12);

  const offline = dashboard(await collector(checkout, {
    PATH: root + ":" + process.env.PATH, FIXTURE: root, SVEGA_CACHE_DIR: root, VEGA_OFFLINE: "1",
  }));
  offline.listen(0, "127.0.0.1");
  await once(offline, "listening");
  t.after(() => offline.close());
  narrow.port = String(offline.address().port);
  const offlineResult = await (await fetch(narrow)).json();
  assert.equal(offlineResult.coverage.source, "unavailable");
  assert.equal(offlineResult.metrics.macos.n, 0);
  assert.equal((await jobCalls()).match(/^api .+$/gm).length, 12);
});

test("job timings measure Windows hosted labels and reject unsupported ones", async () => {
  const { buildTimings, createJobTimingReader } = await import("./timings.mjs");
  const from = Date.UTC(2026, 11, 18, 12);
  const to = from + 60_000;
  const job = { id: 1, name: "check", status: "completed", conclusion: "success", labels: ["windows-latest"],
    runner_id: 42, created_at: iso(from), started_at: iso(from + 1000), completed_at: iso(from + 5000), steps: [] };
  const step = { name: "Run npm run check", conclusion: "success", started_at: iso(from + 2000), completed_at: iso(from + 4000) };
  const payloads = new Map([
    [1, [
      { ...job, name: "check (windows-latest)", steps: [step] },
      { ...job, id: 2, labels: ["windows-2022"], conclusion: "failure", steps: [{ ...step, conclusion: "skipped" }] },
      { ...job, id: 3, labels: ["windows-2025"] },
      { ...job, id: 4, labels: ["windows-2025-vs2026"] },
      { ...job, id: 5, conclusion: "cancelled", runner_id: 0, runner_name: "", completed_at: iso(from + 7000) },
    ]],
    [2, [
      { ...job, name: "check (windows-latest)", labels: ["self-hosted", "Windows"] },
      { ...job, id: 2, labels: ["windows"] },
      { ...job, id: 3, name: "formal-models" },
      { ...job, id: 4, conclusion: "skipped" },
      { ...job, id: 5, name: "check (linux-latest)" },
    ]],
    [3, [{ ...job, labels: ["windows-latest", "ubuntu-latest"] }]],
  ]);
  const read = createJobTimingReader(async (id) => ({ total_count: payloads.get(id).length, jobs: payloads.get(id) }));
  const runs = [...payloads.keys()].map((databaseId) =>
    ({ databaseId, attempt: 1, status: "completed", updatedAt: iso(from + 10_000) }));
  const result = await read({ runs }, { from, to }, "windows");
  const { metrics, distribution, coverage } = buildTimings({ ...result, warnings: [], from, to, step: "1m", includeDistribution: true });
  assert.deepEqual(distribution.windows.map(({ runId, jobId, durationMs, status }) => [runId, jobId, durationMs, status]),
    [[1, 1, 4000, "pass"], [1, 2, 4000, "fail"], [1, 3, 4000, "pass"], [1, 4, 4000, "pass"]]);
  assert.deepEqual(distribution.windowsWait.map(({ durationMs, status }) => [durationMs, status]),
    [[1000, "pass"], [1000, "fail"], [1000, "pass"], [1000, "pass"], [7000, "preStartCancelled"]]);
  assert.deepEqual(distribution.windowsCheck.map(({ jobId, durationMs, status }) => [jobId, durationMs, status]), [[1, 2000, "pass"]]);
  assert.equal(metrics.windows.failed, 1);
  assert.equal(metrics.macos.n, 0);
  assert.equal(metrics.ubuntu.n, 0);
  assert.equal(coverage.fetched, 3);
  assert.equal(coverage.partial, 1);
  assert.deepEqual(coverage.missing, { macos: 3, ubuntu: 3, windows: 2 });
  assert.equal(coverage.missingByMetric.windowsWait, 2);
  assert.equal(coverage.missingByMetric.windowsCheck, 2);
  assert.deepEqual(coverage.preStartCancelled, { macos: 0, ubuntu: 0, windows: 1 });
});

test("distribution keeps zero waits and assigns observations to half-open buckets", async () => {
  const { buildTimings } = await import("./timings.mjs");
  const from = 1000;
  const to = 120001;
  const source = { kind: "ci", durationMs: 0, waitMs: 0, status: "fail", internal: "private" };
  const samples = [from - 1, from, 59999, 60000, 120000, to].map((at) => ({ ...source, at }));
  samples.push({ ...source, at: from, waitMs: undefined }, { ...source, at: from, durationMs: -1, waitMs: -1 });
  const { distribution, metrics } = buildTimings({ samples, warnings: [], from, to, step: "1m", includeDistribution: true });
  assert.deepEqual(distribution.ci.map(({ bucket }) => bucket), [0, 0, 1, 2, 0]);
  assert.deepEqual(distribution.wait.map(({ bucket, durationMs }) => [bucket, durationMs]), [[0, 0], [0, 0], [1, 0], [2, 0]]);
  assert.deepEqual(distribution.ci[0], { at: from, bucket: 0, durationMs: 0, status: "fail", taskId: undefined, runId: undefined, mode: undefined });
  assert.deepEqual(metrics.wait.counts, [2, 1, 1]);
  assert.deepEqual(distribution.gate, []);
});
