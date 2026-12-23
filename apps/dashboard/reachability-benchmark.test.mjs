import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { dashboard } from "./server.mjs";
import { overview } from "./metrics.mjs";

const MIN = 60_000;
const DAY = 86_400_000;
const BUDGET_MS = 30_000;
const now = Date.now();
const at = (minutesAgo) => new Date(now - minutesAgo * MIN).toISOString();
const items = [];
const prs = [];
const runs = [];
const samples = [];

function addMerged(number, mergedAgo, cycle, { ci = "success", passed = true } = {}) {
  const id = "task-" + number;
  const created = mergedAgo + cycle;
  items.push({
    id, title: "Change " + number, stage: "merged", kind: "change", model: "gpt-5",
    createdAt: at(created), updatedAt: at(mergedAgo), pr: number, failedVerdicts: passed ? 0 : 1,
    landing: { prNumber: number, mergedAt: at(mergedAgo), mergeCommitSha: "sha-" + number },
    history: [{ at: at(created - 1), from: "created", to: "in-progress", cause: "observed" }, { at: at(mergedAgo), from: "review-passed", to: "merged", cause: "land" }],
  });
  prs.push({ number, createdAt: at(created), mergedAt: at(mergedAgo), mergeCommit: { oid: "sha-" + number } });
  runs.push({ headSha: "sha-" + number, conclusion: ci, status: "completed", createdAt: at(mergedAgo), updatedAt: at(mergedAgo - 1) });
  samples.push({ runId: id, jobId: "job-" + number, attempt: 1, passed, timestamp: at(mergedAgo + 1), model: "gpt-5" });
}
addMerged(1, 60, 120, { ci: "failure" });
addMerged(2, 120, 90, { passed: false });
for (const [number, ago] of [[11, 1500], [12, 1600], [13, 1700]]) addMerged(number, ago, 10);
for (const [id, age] of [["task-101", 30], ["task-103", 30 * 60]]) {
  items.push({
    id, title: "Open " + id, stage: "checks-passed", kind: "change", model: "gpt-5",
    createdAt: at(age + 10), updatedAt: at(age), history: [{ at: at(age), from: "created", to: "checks-passed", cause: "gate" }],
  });
}

const snapshot = (range) => overview({ repo: "fixture/repo", now: range.to, observedAt: now, range, items, samples, prs, runs, pullRequests: [] });
const collect = async (days, range) => ({ ...snapshot(range), source: "local", syncedAt: null });
collect.v2 = async (range) => {
  const data = snapshot(range);
  return {
    stamp: "reachability", repo: "fixture/repo", syncedAt: null, warnings: [],
    load: async () => ({
      rows: data.explore.rows, records: items, samples, prs, runs, attempts: data.explore.attempts, now, verdicts: async () => [],
    }),
  };
};

let server;
let base;
let ui;
before(async () => {
  server = dashboard(collect).listen(0, "127.0.0.1");
  await once(server, "listening");
  base = "http://127.0.0.1:" + server.address().port;
  ui = await renderer();
});
after(() => server.close());

const get = async (path) => {
  const response = await fetch(base + path);
  assert.equal(response.status, 200, path);
  return response.json();
};

async function renderer() {
  const stubs = {
    "app-context.jsx": `export { rangeParams } from "./url-state.js"; export const useApp = () => globalThis.__bench.app;
      export const useApi = (path, _, options) => { const data = options?.enabled === false ? null : globalThis.__bench.api[path] ?? null; return { data, current: data, fresh: true, loading: false, status: "ready" }; };`,
    "data.js": `export const useAllTasks = (target) => ({ items: globalThis.__bench.tasks[target] ?? [], total: 0, status: "ready" }); export const download = () => {}; export const stamp = () => "";`,
    "Intelligence.jsx": `export const useIntelligence = () => ({ config: null, display: { historyOrder: "newest" }, saveDisplay() {} });
      export const Analysis = () => null; export const InlineTranslation = () => null; export const historyOrderModes = { newest: "新しい順" };`,
    "ExecutionTiming.jsx": "export const ExecutionTiming = () => null;",
    "LiveFactory.jsx": "export default () => null;",
    "TaskAsk.jsx": "export default () => null;",
    "TranslationContent.jsx": "export default () => null;",
  };
  const plugin = {
    name: "stubs",
    setup: (b) => b.onLoad({ filter: /(app-context\.jsx|[\\/]data\.js|Intelligence\.jsx|ExecutionTiming\.jsx|LiveFactory\.jsx|TaskAsk\.jsx|TranslationContent\.jsx)$/ }, (args) => {
      const name = args.path.split("/").at(-1);
      return { contents: stubs[name], loader: "jsx", resolveDir: import.meta.dirname + "/ui" };
    }),
  };
  const bundle = await build({
    stdin: {
      contents: `import { renderToStaticMarkup } from "react-dom/server";
        import Overview from "./ui/screens/Overview.jsx"; import Tasks from "./ui/screens/Tasks.jsx"; import Inspector from "./ui/inspector/Inspector.jsx";
        export const renderOverview = (overview) => renderToStaticMarkup(<Overview overview={overview} />);
        export const renderTasks = (overview) => renderToStaticMarkup(<Tasks overview={overview} />);
        export const renderInspector = (id) => renderToStaticMarkup(<Inspector taskId={id} repo="fixture/repo" />);`,
      resolveDir: import.meta.dirname, loader: "jsx",
    },
    bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic", loader: { ".css": "empty" },
    logLevel: "silent", plugins: [plugin],
  });
  const store = new Map();
  Object.assign(globalThis, {
    location: { hash: "#/overview", pathname: "/", search: "" },
    history: { state: null, replaceState() {}, pushState() {} },
    localStorage: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: (key) => store.delete(key) },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    window: { matchMedia: () => globalThis.matchMedia(), addEventListener() {}, removeEventListener() {} },
  });
  const module = { exports: {} };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
  return module.exports;
}

async function visit(hash) {
  location.hash = hash;
  const [path, query = ""] = hash.slice(2).split("?");
  const params = new URLSearchParams(query);
  const minutes = Number(params.get("last") ?? 1440);
  const range = "minutes=" + minutes;
  const app = {
    params, range: { minutes }, cmp: params.get("cmp") ?? "none", step: "auto", tz: 540, japanese: true, meta: null,
    metrics: { staleHours: 24, targetPerDay: 100, sloTarget: 99, sloWindowDays: 7 },
  };
  const data = await get("/api/overview?" + range);
  const overviewState = { data, current: data, fresh: true };
  const task = params.get("task");
  const target = params.get("target") ?? "tasks";
  globalThis.__bench = {
    app,
    tasks: path === "tasks" ? { [target]: (await get(`/api/v2/tasks?${range}&target=${target}&limit=500`)).items } : {},
    api: {
      "/api/v2/live": await get("/api/v2/live?staleMinutes=1440"),
      "/api/v2/tasks": await get("/api/v2/tasks?active=true&limit=500"),
      ...(task ? { ["/api/v2/tasks/" + task]: await get(`/api/v2/tasks/${task}?${range}`) } : {}),
    },
  };
  if (task) return ui.renderInspector(task);
  return path === "tasks" ? ui.renderTasks(overviewState) : ui.renderOverview(overviewState);
}

const unescape = (href) => href.replaceAll("&amp;", "&");
const taskIds = (html) => [...html.matchAll(/data-task-id="([^"]+)"/g)].map(([, id]) => id);
const openTask = (hash, id) => hash + (hash.includes("?") ? "&" : "?") + "task=" + id;
function kpi(html, id) {
  const card = html.split(`data-kpi="${id}"`)[1].split("data-kpi=")[0];
  return { card, href: unescape(/<a class="kpi card" href="([^"]+)"/.exec(card)[1]) };
}
function within(started) {
  assert.ok(performance.now() - started < BUDGET_MS);
}

test("the longest stopped task reaches its stage, duration and history in one click", async () => {
  const started = performance.now();
  const home = await visit("#/overview");
  const list = home.split('aria-labelledby="longest-heading"')[1];
  const href = unescape(/href="([^"]+)"/.exec(list)[1]);
  assert.match(href, /task=task-103/);
  const detail = await visit(href);
  assert.match(detail, /aria-label="タスク詳細"/);
  assert.match(detail, /レビュー待ち/);
  assert.match(detail, /<dt>現工程<\/dt><dd>1\.3 日<\/dd>/);
  assert.match(detail, /作業履歴[\s\S]*<ol class="history">/);
  within(started);
});

test("metrics worse than yesterday reach the offending PR rows, then the PR link", async () => {
  const started = performance.now();
  const home = await visit("#/overview?last=1440&cmp=previous");
  for (const id of ["throughput", "ci", "cycle"]) assert.match(kpi(home, id).card, /class="delta bad"/, id);
  assert.match(kpi(home, "firstpass").card, /class="delta /);
  assert.equal(kpi(home, "cycle").href, "#/tasks?last=1440&cmp=previous&view=merged&sort=minutes%3Adesc");
  const { href } = kpi(home, "ci");
  assert.equal(href, "#/tasks?last=1440&cmp=previous&view=ciFail");
  const list = await visit(href);
  assert.deepEqual(taskIds(list), ["task-1"]);
  assert.match(list, /PR #1</);
  const detail = await visit(openTask(href, "task-1"));
  assert.match(detail, /href="https:\/\/github.com\/fixture\/repo\/pull\/1"/);
  within(started);
});

test("the first-review breakdown lists job, attempt and model in one click", async () => {
  const started = performance.now();
  const { href } = kpi(await visit("#/overview"), "firstpass");
  assert.equal(href, "#/tasks?target=attempts&first=true&passed=false");
  const list = await visit(href);
  assert.deepEqual(taskIds(list), ["task-2"]);
  const row = /<tr data-task-row="task-2"[\s\S]*?<\/tr>/.exec(list)[0];
  for (const cell of [/col-job[^>]*>job-2</, /col-attempt[^>]*>1</, /不合格/, />gpt-5</]) assert.match(row, cell);
  assert.match(await visit(openTask(href, "task-2")), /aria-label="タスク詳細"/);
  within(started);
});

test("missing comparison and CI evidence are labelled instead of zero", async () => {
  const saved = runs.splice(0);
  const home = await visit("#/overview?last=20000&cmp=previous").finally(() => runs.push(...saved));
  assert.match(kpi(home, "ci").card, /判定済みの CI がありません/);
  assert.match(kpi(home, "ci").card, /前期間比: データなし/);
});
