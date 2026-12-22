import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { collector, dashboard } from "./server.mjs";
import { cellText, sortRows, taskColumns } from "./ui/screens/task-columns.js";
import { causeRows, interventionView, isCohort, modelRows, regressionView } from "./ui/screens/economics-view.js";
import { readFilters, sections, taskViewPatch } from "./ui/url-state.js";

const params = new URLSearchParams("last=4320&section=economics");
const figures = (patch) => ({
  attempts: 4, successfulOutcomes: 2, failedRetries: 2, costedAttempts: 4,
  completeCostCoverage: true, totalUsd: 3, costPerSuccessUsd: 1.5, ...patch,
});
const model = (patch) => ({
  model: "gpt-5", harness: "codex", ...figures(),
  cohorts: {
    bug: figures({ attempts: 1, costedAttempts: 1, totalUsd: 0.5, successfulOutcomes: 0, costPerSuccessUsd: null }),
    change: figures({ attempts: 0, costedAttempts: 0, successfulOutcomes: 0, completeCostCoverage: false, totalUsd: null }),
  },
  ...patch,
});

async function tasksScreen() {
  const noBoot = { name: "no-boot", setup: (b) => b.onLoad({ filter: /app-context\.jsx$/ }, () => ({ contents: "export * from \"./url-state.js\"; export const useApp = null;", resolveDir: import.meta.dirname + "/ui" })) };
  const bundle = await build({ entryPoints: ["ui/screens/Tasks.jsx"], absWorkingDir: import.meta.dirname, bundle: true, write: false, format: "esm", jsx: "automatic", loader: { ".css": "empty" }, logLevel: "silent", plugins: [noBoot] });
  return import("data:text/javascript," + encodeURIComponent(bundle.outputFiles[0].text));
}

test("economics is an analytics section", () => {
  assert.equal(sections.economics, "経済性・介入");
});

test("model costs never invent amounts for missing data", () => {
  const [full] = modelRows([model()], "all", params);
  assert.deepEqual([full.total, full.perSuccess, full.costed], ["$3.00", "$1.50", "4 / 4"]);
  const [partial] = modelRows([model({ completeCostCoverage: false, costedAttempts: 3, totalUsd: 2, costPerSuccessUsd: 1 })], "all", params);
  assert.deepEqual([partial.total, partial.perSuccess, partial.costed], ["未計測", "未計測", "3 / 4"]);
  const [uncosted] = modelRows([model({ attempts: 0, costedAttempts: 0, totalUsd: 0, costPerSuccessUsd: 0 })], "all", params);
  assert.deepEqual([uncosted.total, uncosted.perSuccess], ["未計測", "未計測"]);
});

test("cohort switching reads cohort figures and hides models with no activity", () => {
  const [bug] = modelRows([model()], "bug", params);
  assert.deepEqual([bug.attempts, bug.total, bug.perSuccess], [1, "$0.50", "—"]);
  assert.deepEqual(modelRows([model()], "change", params), []);
  assert.deepEqual(["all", "bug", "change", "other"].map(isCohort), [true, true, true, false]);
});

test("model rows drill down to the filtered task list and keep the period", () => {
  const [row] = modelRows([model()], "all", params);
  assert.equal(row.href, "#/tasks?last=4320&f.model=gpt-5");
  assert.equal(modelRows([model({ model: "モデル未記録" })], "all", params)[0].href, null);
});

test("unavailable interventions show no figures", () => {
  const view = interventionView({ status: "unavailable", totalTasks: 3, intervenedTasks: null, totalMinutes: null, recent: [] }, params);
  assert.deepEqual(view, { measured: false, facts: [], recent: [] });
});

test("measured interventions format facts and link tasks", () => {
  const view = interventionView({
    status: "measured", totalTasks: 4, intervenedTasks: 1, interventionRate: 25, closedCount: 0, openCount: 1,
    totalMinutes: 0, p50Minutes: null,
    recent: [{ id: "i1", taskId: "task-7", operator: "op", startedAt: "2026-01-02T00:00:00Z", endedAt: null, durationMinutes: null }],
  }, params);
  assert.deepEqual(view.facts.map(([, value]) => value), ["25%", "1 / 4 件", "—", "—", "1 件"]);
  assert.equal(view.recent[0].duration, "進行中");
  assert.equal(view.recent[0].href, "#/analytics?last=4320&section=economics&task=task-7");
});

test("regression windows separate unmeasured, immature and measured cohorts", () => {
  const unavailable = regressionView({ status: "unavailable", matureTasks: 2, immatureTasks: 1, rate: null }, params);
  assert.deepEqual([unavailable.badge, unavailable.rate, unavailable.detail], ["未計測", null, "成熟 2 件 / 未成熟 1 件"]);
  const immature = regressionView({ status: "insufficient-maturity", matureTasks: 0, immatureTasks: 5, rate: null }, params);
  assert.deepEqual([immature.badge, immature.rate, immature.detail], ["観測期間未達", null, "成熟 0 件 · 未成熟 5 件"]);
  const measured = regressionView({
    status: "measured", matureTasks: 8, immatureTasks: 2, regressedTasks: 1, rate: 12.5,
    items: [{ id: "r1", taskId: "task-3", prNumber: 9 }],
  }, params);
  assert.deepEqual([measured.badge, measured.rate, measured.detail], [null, "12.5%", "1 / 8 件が回帰 · 未成熟 2 件"]);
  assert.equal(measured.items[0].href, "#/analytics?last=4320&section=economics&task=task-3");
});

test("model rows show failed cost only when it is known", () => {
  const failed = (patch, cohort) => modelRows([model(patch)], cohort, params)[0].failed;
  assert.equal(failed({ failedUsd: 1.25 }, "all"), "$1.25");
  assert.equal(failed({ failedUsd: null }, "all"), "未計測");
  assert.equal(failed({ failedUsd: 1, completeCostCoverage: false }, "all"), "未計測");
  assert.equal(failed({ failedUsd: 1 }, "bug"), "—");
  const change = (patch) => failed({ cohorts: { change: figures(patch) } }, "change");
  assert.deepEqual([change({ failedRetries: 0 }), change({ completeCostCoverage: false })], ["$0.00", "未計測"]);
});

test("causes link to their tasks and to exactly those task rows", async () => {
  const [row] = causeRows([{ causeId: "money.rounding", count: 3, interventions: 0, regressions: 1, trailCount: 2, taskIds: ["task-1", "task-2"] }], params);
  assert.equal(row.breakdown, "介入 0 / 回帰 1 / 履歴 2");
  assert.equal(row.searchHref, "#/tasks?last=4320&ids=task-1%2Ctask-2");
  assert.equal(causeRows([{ causeId: "ci/flaky-timeout", taskIds: [] }], params)[0].searchHref, null);
  const filters = readFilters(new URLSearchParams(row.searchHref.split("?")[1]));
  const { filterRows } = await tasksScreen();
  const rows = ["task-1", "task-2", "task-10"].map((id) => ({ id }));
  assert.deepEqual(filterRows(rows, filters, 60).map(({ id }) => id), ["task-1", "task-2"]);
  assert.deepEqual([taskViewPatch("all", params).ids, taskViewPatch("stale", params).ids], [null, null]);
  assert.equal(row.tasks[0].href, "#/analytics?last=4320&section=economics&task=task-1");
});

test("a drilled task merged before the period is served by id as a table row", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "dashboard-drill-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  execFileSync("git", ["init", "--quiet", repo]);
  const key = createHash("sha256").update(join(repo, ".git")).digest("hex").slice(0, 12);
  const evidence = join(root, "repos", key, "evidence");
  await mkdir(evidence, { recursive: true });
  const at = new Date(Date.now() - 20 * 86_400_000).toISOString();
  await writeFile(join(evidence, "work.json"), JSON.stringify({ items: [
    { id: "task-old", title: "Old", stage: "merged", createdAt: at, updatedAt: at, landing: { prNumber: 1, mergedAt: at }, history: [{ at, from: "created", to: "merged" }] },
  ] }));
  const server = dashboard(await collector(repo, { SVEGA_CACHE_DIR: root, VEGA_OFFLINE: "1", VEGA_TRANSLATE: "0", PATH: process.env.PATH })).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const get = async (path) => (await fetch("http://127.0.0.1:" + server.address().port + path)).json();
  assert.deepEqual((await get("/api/v2/tasks?minutes=10080")).items, []);
  const row = await get("/api/v2/tasks/task-old");
  const { filterRows } = await tasksScreen();
  const filters = readFilters(new URLSearchParams("ids=task-old"));
  assert.deepEqual(filterRows([row], filters, 60), [row]);
  for (const column of taskColumns) {
    assert.deepEqual(sortRows([row], column, "desc"), [row]);
    assert.doesNotMatch(String(cellText(column, row)), /NaN|Invalid|object|undefined/, column.key);
  }
  assert.equal(row.mergedAt, Date.parse(at));
});
