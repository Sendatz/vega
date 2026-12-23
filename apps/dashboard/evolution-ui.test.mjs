import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { collector, dashboard } from "./server.mjs";
import { overview } from "./metrics.mjs";
import {
  backtestView, detectorStatusNames, fixesView, heldLabel, layerNames,
  normalizationView, pyramidView, recurringView,
} from "./ui/screens/evolution-view.js";
import { sections } from "./ui/url-state.js";

const params = new URLSearchParams("last=4320&section=evolution");
const layer = (name, patch) => ({ layer: name, available: true, count: 0, taskCount: 0, sharePct: null, taskIds: [], ...patch });
const summary = (patch) => ({
  shiftLeftPct: 50, totalPreMergeCatches: 2, reviewCatches: 1, productionLeaks: 0,
  productionBreakdown: { regressionsAvailable: false, recordedRegressions: null, postMergeCiFailures: 0 },
  ...patch,
});

async function renderSection(data) {
  const stubs = {
    "app-context.jsx": "export const useApp = () => ({ params: new URLSearchParams() });",
    "ChartFrame.jsx": "export default ({ id, title, empty, children }) => <section data-chart={id}><h3>{title}</h3>{empty ?? children({})}</section>;",
  };
  const plugin = {
    name: "stubs",
    setup: (b) => b.onLoad({ filter: /(app-context|ChartFrame)\.jsx$/ }, (args) => ({
      contents: stubs[args.path.split("/").at(-1)], loader: "jsx", resolveDir: import.meta.dirname + "/ui",
    })),
  };
  const bundle = await build({
    stdin: {
      contents: `import { renderToStaticMarkup } from "react-dom/server"; import { EvolutionSection } from "./ui/screens/EvolutionSection.jsx";
        export const render = (data) => renderToStaticMarkup(<EvolutionSection evolution={{ current: data, status: "ready" }} layout={{ cards: (_, cards) => Object.entries(cards).map(([key, card]) => <div key={key}>{card}</div>) }} />);`,
      resolveDir: import.meta.dirname, loader: "jsx",
    },
    bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic", loader: { ".css": "empty" },
    logLevel: "silent", plugins: [plugin],
  });
  const module = { exports: {} };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
  return module.exports.render(data);
}

test("evolution is an analytics section after economics", () => {
  const keys = Object.keys(sections);
  assert.equal(sections.evolution, "防御層と進化");
  assert.equal(keys.indexOf("evolution"), keys.indexOf("economics") + 1);
});

test("layer and detector vocabulary is closed", () => {
  assert.deepEqual(Object.values(layerNames), ["設計・契約", "型検査", "静的ルール", "実行時テスト", "形式検証", "独立レビュー", "マージ後・本番"]);
  assert.deepEqual(Object.entries(detectorStatusNames).map(([key, { label, tone }]) => [key, label, tone]), [
    ["promoted", "昇格済", "good"], ["backtested", "検証済", "neutral"], ["fixed", "修正済", "good"], ["open", "未対策", "warn"],
  ]);
});

test("the pyramid keeps layer order, links tasks and never shows zero for unmeasured layers", () => {
  const view = pyramidView({
    layers: [layer("production", { available: false, count: null }), layer("design", { count: 2, taskCount: 2, sharePct: 100, taskIds: ["task-1", "task-2"] })],
    summary: summary(),
  }, params);
  assert.deepEqual(view.rows.map((row) => row.layer), Object.keys(layerNames));
  assert.equal(view.rows[0].href, "#/tasks?last=4320&ids=task-1%2Ctask-2");
  assert.equal(view.rows.at(-1).countText, "未計測");
  assert.equal(view.rows[1].countText, "未計測");
  assert.equal(view.regressionNote, "回帰記録: 未計測");
  assert.deepEqual(view.facts.find(([label]) => label === "回帰記録"), ["回帰記録", "未計測"]);
  assert.deepEqual(view.facts.find(([label]) => label === "シフトレフト率"), ["シフトレフト率", "50%"]);
});

test("recorded regressions drop the unmeasured badge", () => {
  const view = pyramidView({ layers: [], summary: summary({ productionBreakdown: { regressionsAvailable: true, recordedRegressions: 0, postMergeCiFailures: null } }) }, params);
  assert.equal(view.regressionNote, null);
  assert.deepEqual(view.facts.slice(-2), [["回帰記録", "0 件"], ["マージ後 CI 失敗", "未計測"]]);
});

test("recurring causes carry the recommended layer, status and drill-down", () => {
  const [row] = recurringView([{
    id: "money.rounding", count: 3, sources: { regressions: 1, interventions: 0, gitCorrections: 2 },
    recommendedLayer: "types", detectorStatus: "backtested", taskIds: ["task-3"], latestSummary: "fix: round",
  }], params);
  assert.deepEqual([row.layer, row.status.label, row.breakdown], ["型検査", "検証済", "回帰 1 / 介入 0 / git 2"]);
  assert.equal(row.href, "#/tasks?last=4320&ids=task-3");
});

test("structural fixes separate held, recurred and unverifiable", () => {
  assert.deepEqual(heldLabel({ held: true }), { label: "再発なし", tone: "good" });
  assert.deepEqual(heldLabel({ held: false, postFixOccurrences: 2 }), { label: "修正後に再発 2 件", tone: "bad" });
  assert.deepEqual(heldLabel({ held: null }), { label: "履歴範囲外（未検証）", tone: "neutral" });
});

test("unavailable backtests and fixes expose no figures", () => {
  assert.deepEqual(backtestView({ status: "unavailable", falsePositiveRate: null }), { measured: false, facts: [], items: [] });
  assert.deepEqual(fixesView({ status: "unavailable", items: [] }, params), { measured: false, facts: [], items: [] });
});

test("measured backtests show rates, promotions, samples and recent runs", () => {
  const view = backtestView({
    status: "measured", falsePositiveRate: 25, falseNegativeRate: 0, promotedRules: 1, totalSamples: 8, passedRuns: 1, windowRuns: 2,
    items: [{ id: "b1", ruleId: "no-x", recordedAt: "2026-01-02T00:00:00Z", passed: true, promoted: true, sampleCount: 8, falsePositives: 1, falseNegatives: 0 }],
  });
  assert.deepEqual(view.facts.slice(0, 4).map(([, value]) => value), ["25%", "0%", "1 件", "8 件"]);
  assert.equal(view.items[0].detail, "サンプル 8 · 誤検知 1 · 見逃し 0");
});

test("normalization reports comparability and missing or truncated sources", () => {
  const view = normalizationView({
    unit: "prevention-event", windowDays: 3, denominatorTasks: null, mergedTasks: null, comparable: false,
    sources: { tasks: true, regressions: false }, gitCoverage: { truncated: true, shallow: false }, githubRunsTruncated: true,
  });
  assert.equal(view.comparable.label, "正規化未完了");
  assert.equal(view.missing, "回帰記録");
  assert.equal(view.truncated, "git 履歴の打ち切り、GitHub の CI 実行の打ち切り");
  assert.equal(view.facts[2][1], "未計測");
});

test("overview reports the previous window's post-merge CI outcomes", () => {
  const day = 86_400_000;
  const now = Date.parse("2026-12-20T00:00:00Z");
  const at = (hoursAgo) => new Date(now - hoursAgo * 3_600_000).toISOString();
  const merged = (number, hoursAgo) => ({ id: "task-" + number, stage: "merged", createdAt: at(hoursAgo + 1), updatedAt: at(hoursAgo), landing: { prNumber: number, mergedAt: at(hoursAgo), mergeCommitSha: "sha-" + number }, history: [] });
  const run = (number, conclusion) => ({ headSha: "sha-" + number, conclusion, status: "completed", createdAt: at(1) });
  const items = [merged(1, 2), merged(2, 30), merged(3, 31)];
  const input = { repo: "fixture/repo", now, range: { from: now - day, to: now }, items, pullRequests: [] };
  const result = overview({ ...input, runs: [run(1, "failure"), run(2, "success"), run(3, "failure")] });
  assert.deepEqual([result.ci.success, result.ci.failed], [0, 1]);
  assert.deepEqual(result.previousCi, { success: 1, failed: 1, pending: 0 });
  assert.equal(overview({ ...input, runs: null }).previousCi, null);
});

test("the served evolution payload renders honest empty states and drill-downs", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "dashboard-evolution-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  execFileSync("git", ["init", "--quiet", repo]);
  const key = createHash("sha256").update(join(repo, ".git")).digest("hex").slice(0, 12);
  const evidence = join(root, "repos", key, "evidence");
  await mkdir(evidence, { recursive: true });
  const at = new Date(Date.now() - 3_600_000).toISOString();
  await writeFile(join(evidence, "work.json"), JSON.stringify({ items: [
    { id: "task-1", title: "One", stage: "in-progress", createdAt: at, updatedAt: at, history: [{ at, from: "checks-passed", to: "in-progress", cause: "verdict" }] },
  ] }));
  const server = dashboard(await collector(repo, { SVEGA_CACHE_DIR: root, VEGA_OFFLINE: "1", VEGA_TRANSLATE: "0", PATH: process.env.PATH })).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/v2/evolution?minutes=1440");
  const html = await renderSection(await response.json());
  for (const id of ["pyramid", "recurring", "backtests", "fixes"]) assert.match(html, new RegExp('data-chart="evolution-' + id + '"'));
  assert.match(html, /回帰記録: 未計測/);
  assert.match(html, /href="#\/tasks\?ids=task-1"/);
  assert.match(html, /未計測<\/span> バックテストはまだ記録されていません。.*svega pack synth-rule.*--samples/);
  assert.match(html, /未計測<\/span> 構造的修正はまだ記録されていません。.*svega pack record-fix/);
  assert.match(html, /正規化未完了/);
});
