import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatContext } from "./chat.mjs";
import { collector, dashboard } from "./server.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "dashboard-control-plane-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await mkdir(repo);
  execFileSync("git", ["init", "--quiet"], { cwd: repo });
  const key = createHash("sha256").update(await realpath(join(repo, ".git"))).digest("hex").slice(0, 12);
  const evidence = join(root, "repos", key, "evidence");
  await mkdir(evidence, { recursive: true });
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const earlier = new Date(Date.now() - 30 * 3_600_000).toISOString();
  await writeFile(join(evidence, "work.json"), JSON.stringify({ items: [1, 2, 3, 4, 5, 6, 7].map((n) => ({
    id: "task-" + n, title: "Fixture", stage: "merged", createdAt: n > 3 ? earlier : at, updatedAt: n > 3 ? earlier : at,
    landing: { mergedAt: n > 3 ? earlier : at, prNumber: n },
  })) }));
  const collect = await collector(repo, { SVEGA_CACHE_DIR: root, VEGA_OFFLINE: "1", VEGA_TRANSLATE: "0", PATH: process.env.PATH });
  const server = dashboard(collect).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const post = (path, body, headers = {}) => fetch(base + path, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const get = async (path) => (await fetch(base + path)).json();
  return { post, get };
}

test("proposals move from draft to decision to linked task with a rollout", async (t) => {
  const { post, get } = await fixture(t);
  const input = { hypothesis: "Parse ids once", acceptanceTest: "bad ids are rejected", recommendedLayer: "types" };
  assert.equal((await post("/api/v2/proposals", input, { Origin: "http://evil.example" })).status, 403);
  assert.equal((await post("/api/v2/proposals", {})).status, 400);
  const created = await post("/api/v2/proposals", input);
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const path = "/api/v2/proposals/" + id;
  assert.equal((await post(path + "/link-task", { taskId: "task-1" })).status, 400);
  assert.equal((await post(path + "/decide", { decision: "approved" })).status, 200);
  assert.equal((await post(path + "/link-task", { taskId: "task-1" })).status, 200);
  const [proposal] = (await get("/api/v2/proposals")).proposals;
  assert.deepEqual([proposal.linkedTaskId, proposal.rollout.status, proposal.rollout.postCount], ["task-1", "unavailable", null]);
});

test("notifications stay off until the repository opts in", async (t) => {
  const { post, get } = await fixture(t);
  const off = await get("/api/v2/notifications");
  assert.deepEqual([off.enabled, off.items], [false, []]);
  assert.equal((await post("/api/v2/repo-settings", { notificationsEnabled: "yes" })).status, 400);
  assert.equal((await post("/api/v2/repo-settings", { notificationsEnabled: true })).status, 200);
  assert.equal((await get("/api/v2/notifications")).enabled, true);
});

test("ask returns validated artifacts and trends that a conversation can store", async (t) => {
  const { post } = await fixture(t);
  const to = Date.now();
  const path = "/api/ask?from=" + (to - 86_400_000) + "&to=" + to;
  const body = { question: "CIの状況は？", turns: [], engine: "metrics" };
  const reply = await (await post(path, body)).json();
  assert.equal(reply.artifacts.chart.id, "ci-success");
  assert.ok(Array.isArray(reply.trends));
  const stream = await (await post(path, body, { Accept: "application/x-ndjson" })).text();
  assert.deepEqual(JSON.parse(stream.trim().split("\n").at(-1)).artifacts.cliEquivalent, "svega pr list-holds --json");
  const first = await (await post(path + "&q=" + encodeURIComponent(body.question), {})).json();
  const cited = first.trends.flatMap((trend) => trend.citations);
  assert.ok(cited.length && cited.every((citation) => first.sources.includes(citation)));
  const general = await (await post(path, { ...body, includeReference: false })).json();
  assert.deepEqual([general.artifacts.chart, general.trends], [null, []]);
  const save = (artifacts) => post("/api/v2/conversations", {
    id: null, taskId: null, version: 0, engine: "metrics",
    turn: { question: body.question, answer: reply.answer, sources: reply.sources, artifacts },
  });
  assert.equal((await save(reply.artifacts)).status, 201);
  assert.equal((await save({ ...reply.artifacts, cliEquivalent: "rm -rf /" })).status, 400);
});

test("model context carries bounded observations, the untrusted notice and cited trends", () => {
  const rows = [{ id: "task-1", pr: 7, inWindow: true, title: "Fixture" }];
  const snapshot = { current: { merged: 6 }, previous: { merged: 10 }, explore: { rows } };
  const { request, sources, trends } = chatContext(snapshot, { from: 0, to: 60_000, label: "選択期間" },
    { question: "task-1 は？", turns: [], engine: "configured" });
  assert.match(request.context.untrustedDataNotice, /inert data/);
  assert.deepEqual(request.context.toolObservations.map(({ id }) => id), ["task-1"]);
  assert.deepEqual([trends[0].metric, sources.includes("pr:7")], ["throughput", true]);
});
