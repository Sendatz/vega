import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { build } from "esbuild";

const bundle = await build({
  stdin: {
    contents: `import { renderToStaticMarkup } from "react-dom/server";
      import { ProposalItem } from "./ui/ProposalPanel.jsx";
      import { AskArtifacts } from "./ui/palette/GlobalAsk.jsx";
      import { Notices } from "./ui/settings/Settings.jsx";
      export { fromServer, toServer } from "./ui/settings/Settings.jsx";
      export { readReply } from "./ui/Chat.jsx";
      export const item = (proposal) => renderToStaticMarkup(<ProposalItem proposal={proposal} />);
      export const artifacts = (value) => renderToStaticMarkup(<AskArtifacts artifacts={value} />);
      export const notices = (items) => renderToStaticMarkup(<Notices items={items} />);`,
    resolveDir: import.meta.dirname, loader: "jsx",
  },
  bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic", loader: { ".css": "empty" },
  logLevel: "silent",
  plugins: [{ name: "app", setup: (b) => b.onLoad({ filter: /app-context\.jsx$/ }, () => ({
    contents: "export const useApp = () => ({}); export const useApi = () => ({});", loader: "js",
  })) }],
});
const module = { exports: {} };
new Function("require", "module", "exports", "document", "location", "history", "localStorage", "window", bundle.outputFiles[0].text)(
  createRequire(import.meta.url), module, module.exports,
  { documentElement: { dataset: {} } }, { hash: "", search: "" }, {}, { getItem: () => null }, { addEventListener() {} });
const ui = module.exports;

test("a proposal exposes its command only after approval", () => {
  const proposal = { title: "t", hypothesis: "h", recommendedLayer: "types", acceptanceTest: "a", executableHandoff: null };
  const draft = ui.item({ ...proposal, status: "draft", cliHandoff: "svega task add 'h'" });
  assert.match(draft, /承認待ち（未実行）.*承認.*却下/);
  assert.doesNotMatch(draft, /svega task add/);
  const rejected = ui.item({ ...proposal, status: "rejected" });
  assert.match(rejected, /却下済み/);
  assert.doesNotMatch(rejected, /<button/);
  const approved = ui.item({
    ...proposal, status: "approved", executableHandoff: "svega task add 'h'",
    rollout: { status: "recurred", summaryJa: "再発1件", feedbackLayer: "formal-models" },
  });
  assert.match(approved, /svega task add.*task-N.*ロールアウト比較.*再発1件.*形式検証/);
});

test("validated artifacts and notifications render only what exists", () => {
  assert.equal(ui.artifacts({ chart: null, savedView: null, cliEquivalent: null }), "");
  const html = ui.artifacts({
    chart: { id: "ci-success", summaryJa: "CI の要約" },
    savedView: { labelJa: "CI と SLO", href: "#/analytics?section=ci" }, cliEquivalent: "svega status",
  });
  assert.match(html, /マージ後 CI と SLO.*CI の要約.*CI と SLO.*<code>svega status<\/code>.*コピー/);
  const chart = (id) => ui.artifacts({ chart: { id, summaryJa: null } });
  assert.match(chart("throughput"), />スループット</);
  assert.match(chart("unknown-chart"), />unknown-chart</);
  assert.equal(ui.notices([]), "");
  assert.match(ui.notices([{ id: "n", severity: "critical", titleJa: "保留中", href: "#/tasks" }]), /banner bad.*保留中/);
});

test("a streamed reply keeps artifacts and trends", async () => {
  const artifacts = { chart: null, savedView: null, cliEquivalent: "svega status" };
  const events = [{ type: "delta", text: "回答" }, { type: "done", sources: [], prUnavailable: false, artifacts, trends: [] }];
  const reply = await ui.readReply(new Response(events.map((event) => JSON.stringify(event)).join("\n") + "\n", {
    headers: { "Content-Type": "application/x-ndjson" },
  }), () => {});
  assert.deepEqual([reply.artifacts, reply.trends], [artifacts, []]);
});

test("local notifications are off unless the server says on", () => {
  assert.equal(ui.fromServer({ slo: {} }).notificationsEnabled, false);
  assert.equal(ui.toServer(ui.fromServer({ slo: {}, notificationsEnabled: true })).notificationsEnabled, true);
});
