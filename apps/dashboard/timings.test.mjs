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
  await writeFile(join(root, "gh"), `#!/bin/sh
printf '%s\\n' "$*" >> "$FIXTURE/calls"
if [ "$1" = run ]; then cat "$FIXTURE/runs.json"; else echo '[]'; fi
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
  const calls = (await readFile(join(root, "calls"), "utf8")).trim().split("\n");
  assert.equal(calls.length, 3);
  assert.match(calls.find((line) => line.startsWith("run ")), /startedAt,databaseId,attempt/);
});
