import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createOrcaReader } from "./factory.mjs";
import { dashboard } from "./server.mjs";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();

const records = [
  { id: "task-1", title: "Parent", stage: "in-progress", updatedAt: ago(50), splitInto: { childIds: ["task-2"] } },
  { id: "task-2", title: "Child", stage: "created", updatedAt: ago(40), splitFrom: { parentId: "task-1" } },
];
const rows = records.map((record) => ({ id: record.id, active: true, stageMinutes: 10 }));
const stdout = JSON.stringify({
  ok: true,
  result: {
    worktrees: [{
      repo: "vega", path: "/w/a", displayName: "a", branch: "refs/heads/feature/a",
      agents: ["done", "working", "idle"].map((state) => ({ orcaSessionId: state, agentType: "codex", state })),
    }],
  },
});

async function serve(t, env) {
  const orca = createOrcaReader({ repo: "vega", env, platform: "linux", execFileImpl: async () => ({ stdout }) });
  const collect = async () => ({});
  collect.v2 = async () => ({ stamp: "fixed", load: async () => ({ records, rows, enrichedRows: rows, now: NOW }) });
  collect.factory = async () => ({
    orca: await orca(),
    holds: { items: [{ id: "h1", featureId: "checkout", reason: "ci", recordedAt: NOW - 60_000 }] },
    dispatch: { requests: [{ requestId: "r1", taskId: "task-1", stage: "build", status: "issued", expiresAt: NOW + 1 }] },
  });
  const server = dashboard(collect);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return "http://127.0.0.1:" + server.address().port;
}

test("the built bundle ships the Live Factory panel and its styles", async (t) => {
  const base = await serve(t, {});
  const script = (await (await fetch(base + "/app.js")).text())
    .replace(/\\u([0-9a-f]{4})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
  for (const text of [
    "/api/v2/factory", "ライブファクトリー", "Orca 接続中", "Orca 未接続", "稼働中のワーカーはありません", "ブロッカーなし",
    "自動マージ保留", "人間介入中", "CI 失敗", "ゲート失敗", "依存待ち", "滞留", "子タスク残",
  ]) assert.ok(script.includes(text), "bundle is missing " + text);
  const style = await (await fetch(base + "/style.css")).text();
  assert.match(style, /\.factory-panel\{[^}]*grid-column:1\s*\/\s*-1/);
});

test("factory payload carries the fields the panel reads for workers, leases, chains and blockers", async (t) => {
  const body = await (await fetch((await serve(t, {})) + "/api/v2/factory?staleMinutes=240")).json();
  assert.deepEqual(body.orca.summary, { worktrees: 1, workers: 3, working: 1, idle: 1, done: 1 });
  assert.deepEqual(body.orca.workers.map((w) => [w.agent, w.state, w.workspace, w.branch, w.title]), [
    ["codex", "done", "a", "feature/a", null],
    ["codex", "working", "a", "feature/a", null],
    ["codex", "idle", "a", "feature/a", null],
  ]);
  assert.deepEqual(body.queues.dispatch.activeLeases.map((l) => [l.requestId, l.taskId, l.stage]), [["r1", "task-1", "build"]]);
  assert.deepEqual(body.queues.dependencies.map((d) => [d.id, d.childIds.length, d.openChildCount, d.blocked]), [
    ["task-1", 1, 1, true], ["task-2", 0, 0, false],
  ]);
  assert.deepEqual(body.blockers.map((b) => [b.severity, b.kind, b.taskId, b.ageMinutes]), [
    ["critical", "automation-hold", null, 1], ["medium", "dependency-blocked", "task-1", 50],
  ]);
});

test("factory payload reports offline Orca without failing the request", async (t) => {
  const response = await fetch((await serve(t, { VEGA_OFFLINE: "1" })) + "/api/v2/factory");
  assert.equal(response.status, 200);
  const { orca, blockers } = await response.json();
  assert.deepEqual([orca.available, orca.workers.length, orca.summary.worktrees], [false, 0, 0]);
  assert.equal(blockers[0].severity, "critical");
});
