import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { createRepoRegistry } from "./multi-repo.mjs";
import { dashboard } from "./server.mjs";
import { sections } from "./ui/url-state.js";

const stubs = {
  "app-context.jsx": "export const useApp = () => globalThis.reposFixture.app; export const useApi = (path, params) => { globalThis.reposFixture.requests.push([path, params]); return globalThis.reposFixture.api; };",
  "ChartFrame.jsx": "export default ({ id, empty, footer, children }) => <section data-chart={id}>{empty ?? <>{children({})}{footer}</>}</section>;",
};
const bundle = await build({
  stdin: {
    contents: `import { renderToStaticMarkup } from "react-dom/server"; import { ReposCompareSection } from "./ui/screens/ReposCompareSection.jsx";
      export const render = (base) => renderToStaticMarkup(<ReposCompareSection base={base} layout={{ cards: (_, cards) => Object.values(cards) }} />);`,
    resolveDir: import.meta.dirname, loader: "jsx",
  },
  bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic", logLevel: "silent",
  plugins: [{ name: "stubs", setup: (b) => b.onLoad({ filter: /(app-context|ChartFrame)\.jsx$/ }, (args) => ({
    contents: stubs[args.path.split("/").at(-1)], loader: "jsx", resolveDir: import.meta.dirname + "/ui",
  })) }],
});
const compiled = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports);

const keys = [
  "merged", "throughputPerDay", "cycleP50Minutes", "firstPassPercent", "ciSuccessRatePercent", "sloBurnedPercent",
  "activeWorkItems", "staleWorkItems", "humanInterventionRatePercent", "shiftLeftRatePercent",
];
const metrics = (values) => Object.fromEntries(keys.map((key, n) => [key, values[n] ?? null]));
const normalization = { from: 0, to: 604_800_000, staleMinutes: 1440, sloWindowDays: 7, sloTarget: 99 };
const alpha = { id: "aaa", repo: "alpha", nativeSettingsDiffers: false, metrics: metrics([2, 0.286, 120, 100, 75, 250, 1, 0, 12.5, 50]) };
const beta = { id: "bbb", repo: "beta", nativeSettingsDiffers: true, metrics: metrics([]) };

function render(api, app = {}) {
  globalThis.reposFixture = { app: { repoId: null, defaultRepoId: "aaa", ...app }, api, requests: [] };
  const html = compiled.exports.render({ minutes: "10080", step: "1d", tzOffsetMin: 540 });
  const rows = [...html.matchAll(/<tr([^>]*)>(<td>.*?)<\/tr>/g)].map(([, attributes, cells]) => ({
    attributes, name: cells.split("</td>")[0], values: [...cells.matchAll(/<td class="num">(.*?)<\/td>/g)].map(([, value]) => value),
  }));
  return { html, rows, requests: globalThis.reposFixture.requests };
}

test("the comparison section shows shared definitions, real zeros and dashes for missing feeds", () => {
  assert.equal(sections.repos, "リポジトリ比較");
  const { html, rows, requests } = render({ current: { normalization, repos: [alpha, beta] }, status: "ready" });
  assert.deepEqual(requests, [["/api/v2/repos/compare", { minutes: "10080" }]]);
  assert.deepEqual([...html.matchAll(/<dd>(.*?)<\/dd>/g)].map(([, value]) => value), ["7 日", "1 日", "7 日", "99%"]);
  assert.deepEqual(rows[0].values, ["2", "0.29", "2 時間", "100%", "75%", "250%", "1", "0", "12.5%", "50%"]);
  assert.deepEqual(rows[1].values, keys.map(() => "—"));
  assert.deepEqual(rows.map(({ name }) => name.includes("固有設定あり")), [false, true]);
  assert.doesNotMatch(html, /VEGA_REPOS/);
});

test("the selected repository is highlighted and the others can be opened", () => {
  const api = { current: { normalization, repos: [alpha, beta] }, status: "ready" };
  for (const [app, index] of [[{}, 0], [{ repoId: "bbb" }, 1]]) {
    const { rows } = render(api, app);
    assert.deepEqual(rows.map(({ attributes }) => attributes.includes("selected")), [index === 0, index === 1]);
    assert.deepEqual(rows.map(({ name }) => name.includes("<button")), [index !== 0, index !== 1]);
  }
});

test("a single repository gets guidance and a failed request gets a message", () => {
  assert.match(render({ current: { normalization, repos: [alpha] }, status: "ready" }).html, /VEGA_REPOS/);
  assert.match(render({ current: null, status: "error" }).html, /取得できませんでした/);
  assert.match(render({ current: null, status: "loading" }).html, /読み込み中/);
});

test("chat loads the comparison only for comparison questions", async (t) => {
  const requests = [];
  let loads = 0;
  const entry = (id) => ({ id, repo: id, collect: Object.assign(async () => ({ current: {}, previous: {}, tasks: [] }), {
    v2: async () => { loads++; throw new Error("offline"); },
    ai: { prepareChat: async () => async (request) => { requests.push(request); return "ok"; } },
  }) });
  const server = dashboard(createRepoRegistry([entry("aaa"), entry("bbb")])).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  const ask = async (question, turns = []) => {
    const response = await fetch(`${origin}/api/ask?repo=bbb&from=${Date.now() - 86_400_000}&to=${Date.now()}`, {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ engine: "apple", question, turns }),
    });
    assert.equal(response.status, 200);
    return { reply: await response.json(), context: requests.at(-1).context };
  };
  assert.equal("repositoryComparison" in (await ask("CI の状況は？")).context, false);
  assert.equal(loads, 0);
  const { reply, context } = await ask("リポジトリを比較して");
  assert.equal(reply.artifacts.chart.id, "repos-compare");
  const { normalization: { from, to, ...definitions }, total, rows } = context.repositoryComparison;
  assert.deepEqual([definitions, total], [{ staleMinutes: 1440, sloWindowDays: 7, sloTarget: 99 }, 2]);
  assert.deepEqual(rows.map(({ id, merged }) => [id, merged]), [["aaa", null], ["bbb", null]]);
  const followUp = await ask("どちらが速い？", [{ question: "リポジトリを比較して", answer: "ok" }]);
  assert.equal(followUp.context.repositoryComparison.rows.length, 2);
});
