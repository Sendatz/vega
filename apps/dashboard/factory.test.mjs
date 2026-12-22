import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { buildFactory, createOrcaReader } from "./factory.mjs";
import { dashboard } from "./server.mjs";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();

const payload = JSON.stringify({
  ok: true,
  result: {
    worktrees: [
      {
        repo: "vega", path: "/w/a", displayName: "a", branch: "refs/heads/feature/a", isArchived: false,
        preview: "SECRET-PREVIEW",
        agents: [{
          orcaSessionId: "s1", agentType: "codex", state: "working", conversationName: "Fix", hasLivePty: true,
          prompt: "SECRET-PROMPT", lastAssistantMessage: "SECRET-REPLY", toolInput: "SECRET-TOOL",
        }],
      },
      { repo: "other", path: "/w/checkout", branch: "main", agents: [{ address: "term_1" }] },
      { repo: "vega", path: "/w/old", isArchived: true },
      { repo: "other", path: "/w/b" },
    ],
  },
});

function reader(options = {}) {
  const calls = [];
  const read = createOrcaReader({
    checkout: "/w/checkout",
    repo: "Sendatz/vega",
    env: { HOME: "/h" },
    platform: "linux",
    exists: () => false,
    execFileImpl: async (file, args, execOptions) => {
      calls.push({ file, args, execOptions });
      return { stdout: payload };
    },
    ...options,
  });
  return { read, calls };
}

test("Orca executable resolution never runs bare orca on Linux", async () => {
  const executable = async (options) => {
    const { read, calls } = reader(options);
    await read();
    return calls[0]?.file;
  };
  const app = "/Applications/Orca.app/Contents/Resources/bin/orca";
  assert.equal(await executable({}), "orca-ide");
  assert.equal(await executable({ env: { ORCA_CLI_COMMAND: "/opt/orca" } }), "/opt/orca");
  assert.equal(await executable({ env: { ORCA_CLI_COMMAND: "" } }), "orca-ide");
  assert.equal(await executable({ platform: "darwin", exists: () => true }), app);
  assert.equal(await executable({ platform: "darwin", exists: (path) => path.startsWith("/h/") }), "/h" + app);
  assert.equal(await executable({ platform: "darwin" }), "orca");
  assert.equal(await executable({ platform: "win32" }), undefined);
});

test("Orca collector runs one bounded command, caches it and strips private fields", async () => {
  const { read, calls } = reader();
  const [first, second] = await Promise.all([read(), read()]);
  assert.equal(first, second);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ["worktree", "ps", "--environment", "local", "--limit", "200", "--json"]);
  assert.equal(calls[0].execOptions.timeout, 2500);
  await read({ force: true });
  assert.equal(calls.length, 2);
  assert.deepEqual(first.worktrees.map((wt) => [wt.path, wt.branch, wt.agentCount]), [
    ["/w/a", "feature/a", 1], ["/w/checkout", "main", 1],
  ]);
  assert.deepEqual(first.workers.map((worker) => [worker.sessionId, worker.agent, worker.state, worker.title]), [
    ["s1", "codex", "working", "Fix"], ["term_1", "unknown", "idle", null],
  ]);
  assert.doesNotMatch(JSON.stringify(first), /SECRET/);
  const expired = reader({ ttlMs: 0 });
  await expired.read();
  await expired.read();
  assert.equal(expired.calls.length, 2);
});

test("Orca collector reports offline, missing, timed out and invalid output without throwing", async () => {
  const offline = reader({ env: { VEGA_OFFLINE: "1" } });
  assert.deepEqual(await offline.read(), {
    available: false, reason: "offline", syncedAt: null, worktrees: [], workers: [],
  });
  assert.equal(offline.calls.length, 0);
  const reason = async (execFileImpl) => (await reader({ execFileImpl }).read()).reason;
  const failing = (fields) => async () => {
    throw Object.assign(new Error("failed"), fields);
  };
  assert.equal(await reason(failing({ code: "ENOENT" })), "not-installed");
  assert.equal(await reason(failing({ killed: true })), "unavailable");
  assert.equal(await reason(async () => ({ stdout: "not json" })), "unavailable");
  assert.equal(await reason(async () => ({ stdout: '{"ok":false}' })), "unavailable");
});

const records = [
  { id: "task-1", title: "Parent", stage: "in-progress", updatedAt: ago(50), splitInto: { childIds: ["task-2", "task-3"] } },
  { id: "task-2", title: "Child", stage: "created", updatedAt: ago(40), splitFrom: { parentId: "task-1" } },
  { id: "task-3", title: "Done child", stage: "merged", splitFrom: { parentId: "task-1" } },
  { id: "task-4", title: "Red gate", stage: "in-progress", history: [{ at: ago(30) }], lastGate: { failing: ["unit"] } },
  { id: "task-5", title: "Red CI", stage: "review-passed", pr: 9, activeRun: { kind: "gate" }, updatedAt: ago(20) },
  { id: "task-6", title: "Old", stage: "checks-passed", updatedAt: ago(500) },
  { id: "task-7", title: "Closed", stage: "stopped" },
];
const rows = records.map((record) => ({
  id: record.id,
  active: !["merged", "stopped"].includes(record.stage),
  stageMinutes: record.id === "task-6" ? 500 : 10,
  currentGate: record.id === "task-4",
  ci: record.id === "task-5" ? "failure" : null,
  pr: record.pr ?? null,
}));

test("blockers rank by severity, then oldest first, across every source", () => {
  const result = buildFactory({
    records,
    rows,
    now: NOW,
    holds: {
      items: [
        { id: "new", featureId: "checkout", reason: "ci", recordedAt: NOW - 60_000 },
        { id: "unknown", featureId: "task-5", reason: "release" },
        { id: "old", featureId: "search", reason: "feature", recordedAt: NOW - 120_000 },
        { id: "gone", featureId: "x", reason: "ci", resolved: true },
      ],
    },
    interventions: {
      items: [
        { id: "int-1", taskId: "task-6", startedAt: ago(90) },
        { id: "int-2", taskId: "task-2", startedAt: ago(5), endedAt: ago(1) },
      ],
    },
  });
  assert.deepEqual(result.blockers.map((blocker) => blocker.id), [
    "automation-hold:old", "automation-hold:new", "automation-hold:unknown",
    "human-intervention:int-1", "gate-failure:task-4", "ci-failure:task-5",
    "stale:task-6", "dependency-blocked:task-1",
  ]);
  assert.deepEqual(result.blockers[3], {
    id: "human-intervention:int-1", kind: "human-intervention", severity: "high", taskId: "task-6",
    prNumber: null, title: "Old", stage: "checks-passed", since: NOW - 90 * 60_000, ageMinutes: 90,
    summary: "Human intervention in progress",
  });
  assert.equal(result.blockers[2].prNumber, 9);
  assert.equal(result.blockers[4].summary, "Gate failing: unit");
});

test("queues count open stages, split links and held dispatch leases", () => {
  const request = { requestId: "r1", taskId: "task-4", stage: "review", observedHead: "a", expiresAt: NOW - 1 };
  const { queues } = buildFactory({
    records,
    rows,
    now: NOW,
    dispatch: {
      owner: "me",
      generation: 2,
      requests: [
        { ...request, status: "confirmed", receipt: "SECRET-RECEIPT" },
        { ...request, requestId: "r2", status: "completed" },
      ],
    },
  });
  assert.deepEqual(queues.stages.map((s) => [s.stage, s.count, s.activeRuns, s.oldestMinutes]), [
    ["created", 1, 0, 10], ["in-progress", 2, 0, 10], ["checks-passed", 1, 0, 500], ["review-passed", 1, 1, 10],
  ]);
  assert.deepEqual(queues.dependencies.map((d) => [d.id, d.parentId, d.openChildCount, d.blocked]), [
    ["task-1", null, 1, true], ["task-2", "task-1", 0, false], ["task-3", "task-1", 0, false],
  ]);
  assert.deepEqual(queues.dispatch, {
    available: true, owner: "me", generation: 2,
    activeLeases: [{ ...request, status: "confirmed", expired: true }],
  });
});

test("missing inputs default to unavailable and empty", () => {
  const result = buildFactory({ now: NOW });
  assert.equal(result.orca.available, false);
  assert.deepEqual(result.orca.summary, { worktrees: 0, workers: 0, working: 0, idle: 0, done: 0 });
  assert.deepEqual(result.queues.dispatch, { available: false, owner: null, generation: null, activeLeases: [] });
  assert.deepEqual(result.queues.dependencies, []);
  assert.deepEqual(result.blockers, []);
});

test("GET /api/v2/factory serves the payload with an ETag and tolerates a missing collector", async (t) => {
  const collect = async () => ({});
  collect.v2 = async () => ({
    stamp: "fixed",
    load: async () => ({ records, rows, enrichedRows: rows, now: NOW }),
  });
  const server = dashboard(collect);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port + "/api/v2/factory";
  const bare = await fetch(url);
  assert.equal(bare.status, 200);
  const body = await bare.json();
  assert.equal(body.orca.available, false);
  assert.ok(body.blockers.some((blocker) => blocker.kind === "gate-failure"));
  const forced = [];
  let syncedAt = ago(1);
  collect.factory = async ({ force }) => {
    forced.push(force);
    return { orca: { available: true, syncedAt, workers: [{ state: "working" }] } };
  };
  const first = await fetch(url);
  const tag = first.headers.get("etag");
  assert.equal((await first.json()).orca.summary.working, 1);
  assert.equal((await fetch(url, { headers: { "if-none-match": tag } })).status, 304);
  syncedAt = ago(0);
  assert.equal((await fetch(url, { headers: { "if-none-match": tag } })).status, 200);
  await (await fetch(url + "?force=1")).text();
  assert.deepEqual(forced, [false, false, false, true]);
  assert.equal((await fetch(url + "?staleMinutes=0")).status, 400);
  assert.equal((await fetch(url, { method: "POST" })).status, 405);
});
