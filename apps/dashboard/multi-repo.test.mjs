import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { createRepoRegistry, repoPaths } from "./multi-repo.mjs";
import { collector, dashboard } from "./server.mjs";

const HOUR = 3_600_000;
const ago = (hours) => new Date(Date.now() - hours * HOUR).toISOString();

async function repository(root, name, items, sample) {
  const cwd = join(root, name);
  execFileSync("git", ["init", "--quiet", cwd]);
  const collect = await collector(cwd, { SVEGA_CACHE_DIR: root, VEGA_OFFLINE: "1", VEGA_TRANSLATE: "0", PATH: process.env.PATH });
  const write = async (dir, file, value) => {
    await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, dir, file), JSON.stringify(value));
  };
  if (items) await write(join("repos", collect.id, "evidence"), "work.json", { items });
  if (sample) await write("economics", collect.id + ".jsonl", sample);
  return collect;
}

async function serve(t, source) {
  const server = dashboard(source, { prometheus: true }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const headers = { Origin: base, "Content-Type": "application/json" };
  const send = (path, method = "GET", body) => fetch(base + path, { method, headers, body: body && JSON.stringify(body) });
  return { send, get: async (path) => (await send(path)).json() };
}

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "dashboard-multi-repo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const open = (id, hours) => ({ id, title: id, stage: "in-progress", createdAt: ago(hours), updatedAt: ago(hours) });
  const merged = (id, hours, prNumber) => ({ ...open(id, hours + 2), stage: "merged", landing: { mergedAt: ago(hours), prNumber } });
  const a = await repository(root, "alpha", [merged("task-1", 3, 1), merged("task-2", 4, 2), open("task-a", 30)],
    { runId: "task-1", jobId: "j", attempt: 1, passed: true, timestamp: ago(3) });
  const b = await repository(root, "beta", [merged("task-1", 5, 1), open("task-b", 30)]);
  const c = await repository(root, "gamma");
  return { a, b, c, ...await serve(t, [a, b, c, a]) };
}

test("repository paths keep the primary first and ignore blanks and duplicates", () => {
  const paths = (args, env = {}) => repoPaths(args, env, "/w");
  const at = (...names) => names.map((name) => resolve("/w", name));
  assert.deepEqual(paths(["one", "--repos", "two,, one" + delimiter + "three"]), at("one", "two", "three"));
  assert.deepEqual(paths([], { VEGA_REPOS: "two" }), at(".", "two"));
  assert.deepEqual(paths(["--repos=three"], { VEGA_REPOS: "two" }), at(".", "three"));
});

test("a bare collector is the default repository and an ambiguous selection matches none", () => {
  const collect = async () => ({});
  const registry = createRepoRegistry(collect);
  assert.deepEqual(registry.describe(), { defaultId: "default", repos: [{ id: "default", repo: "default", root: null }] });
  assert.equal(registry.select(new URLSearchParams("repo=")).collect, collect);
  assert.equal(registry.select(new URLSearchParams("repo=default&repo=other")), undefined);
  assert.throws(() => createRepoRegistry([]), RangeError);
});

test("repositories are listed once and a selected one is read and written without touching the default", async (t) => {
  const { a, b, c, get, send } = await fixture(t);
  assert.match(a.id, /^[0-9a-f]{12}$/);
  const repos = [a, b, c].map(({ id, repo, checkout }) => ({ id, repo, root: checkout }));
  assert.deepEqual(await get("/api/v2/repos"), { defaultId: a.id, repos });

  const at = (path, id) => path + "?repo=" + id;
  const ids = async (path) => (await get(path)).items.map(({ id }) => id).sort();
  for (const path of ["/api/v2/tasks", "/api/v2/tasks?repo="])
    assert.deepEqual(await ids(path), ["task-1", "task-2", "task-a"]);
  assert.deepEqual(await ids(at("/api/v2/tasks", b.id)), ["task-1", "task-b"]);
  assert.equal((await send(at("/api/v2/tasks/task-a", b.id))).status, 404);
  assert.equal((await get(at("/api/overview", b.id))).repo, "beta");
  const writes = [
    ["/api/v2/repo-settings", { staleMinutes: 60 }],
    ["/api/v2/proposals", { hypothesis: "h", acceptanceTest: "t", recommendedLayer: "types" }],
    ["/api/v2/conversations", { id: null, taskId: null, version: 0, engine: "metrics", turn: { question: "q", answer: "a", sources: [] } }],
  ];
  const before = await Promise.all(writes.map(([path]) => get(path)));
  for (const [path, body] of writes) assert.ok((await send(at(path, b.id), "POST", body)).ok, path);
  assert.deepEqual(await Promise.all(writes.map(([path]) => get(path))), before);
  assert.equal((await get(at("/api/v2/repo-settings", b.id))).staleMinutes, 60);
  assert.equal((await get(at("/api/v2/proposals", b.id))).proposals.length, 1);
  assert.equal((await get(at("/api/v2/conversations", b.id))).items.length, 1);
});

test("an unknown or repeated repository is 404 on every scoped route", async (t) => {
  const { a, b, get, send } = await fixture(t);
  const v2 = ["meta", "tasks", "tasks/task-1", "live", "stream", "repo-settings", "proposals", "conversations", "annotations"];
  const reads = ["/api/overview", "/api/ask?q=x", "/api/pr?number=1", "/api/settings", "/metrics", ...v2.map((route) => "/api/v2/" + route)];
  const writes = ["/api/settings", "/api/generate", "/api/ask", "/api/task-ask", ...v2.slice(-4).map((route) => "/api/v2/" + route)];
  const requests = [...reads.map((path) => [path]), ...writes.map((path) => [path, "POST", { staleMinutes: 5 }])];
  for (const selection of ["repo=unknown", `repo=${a.id}&repo=${b.id}`])
    for (const [path, ...rest] of requests)
      assert.equal((await send(path + (path.includes("?") ? "&" : "?") + selection, ...rest)).status, 404, path);
  assert.equal((await get("/api/v2/repo-settings")).staleMinutes, 1440);
});

test("a selected repository scopes chat and ETags while the repository index ignores it", async (t) => {
  const { a, b, send } = await fixture(t);
  const range = `?from=${Date.now() - 24 * HOUR}&to=${Date.now()}&repo=`;
  const chat = (id) => send("/api/ask" + range + id, "POST", { engine: "metrics", question: "マージ数は？", turns: [] });
  for (const [id, own, other] of [[b.id, /1 ?件/, /2 ?件/], [a.id, /2 ?件/, /1 ?件/]]) {
    const response = await chat(id);
    assert.equal(response.status, 200);
    const { answer } = await response.json();
    assert.match(answer, own);
    assert.doesNotMatch(answer, other);
  }
  assert.equal((await chat("bogus")).status, 404);
  const empty = (id) => ({ id, repo: "same", collect: { v2: async () => ({ stamp: "", load: async () => ({ timingSamples: [], timingWarnings: [] }) }) } });
  const twins = await serve(t, createRepoRegistry([empty("one"), empty("two")]));
  const [one, again, two] = await Promise.all(["one", "one", "two"].map(async (id) => (await twins.send("/api/v2/timings" + range + id)).headers.get("etag")));
  assert.ok(one);
  assert.equal(again, one);
  assert.notEqual(two, one);
  for (const path of ["/api/v2/repos?", "/api/v2/repos/compare?days=7&"])
    assert.equal((await send(path + "repo=" + b.id)).status, 200, path);
});

test("comparison applies one definition to every repository and never turns missing data into zero", async (t) => {
  const { a, b, c, get, send } = await fixture(t);
  await send("/api/v2/repo-settings?repo=" + b.id, "POST", { staleMinutes: 10_000, slo: { windowDays: 30 } });
  const { normalization, repos } = await get("/api/v2/repos/compare?days=7");
  const { from, to, ...definitions } = normalization;
  assert.deepEqual([to - from, definitions], [7 * 24 * HOUR, { staleMinutes: 1440, sloWindowDays: 7, sloTarget: 99 }]);
  assert.deepEqual(repos.map(({ id, nativeSettingsDiffers }) => [id, nativeSettingsDiffers]), [[a.id, false], [b.id, true], [c.id, false]]);
  const shared = {
    cycleP50Minutes: 120, activeWorkItems: 1, staleWorkItems: 1,
    ciSuccessRatePercent: null, sloBurnedPercent: null, humanInterventionRatePercent: null, shiftLeftRatePercent: null,
  };
  assert.deepEqual(repos[0].metrics, { merged: 2, throughputPerDay: 0.286, firstPassPercent: 100, ...shared });
  assert.deepEqual(repos[1].metrics, { merged: 1, throughputPerDay: 0.143, firstPassPercent: null, ...shared });
  assert.ok(Object.values(repos[2].metrics).every((value) => value === null));
  const aligned = await get("/api/v2/repos/compare?days=7&staleMinutes=10000&windowDays=30");
  assert.deepEqual(aligned.repos.map((entry) => [entry.nativeSettingsDiffers, entry.metrics.staleWorkItems]), [[true, 0], [false, 0], [true, null]]);
  for (const query of ["days=3", "staleMinutes=0", "windowDays=91", "target=0", "target=x"])
    assert.equal((await send("/api/v2/repos/compare?" + query)).status, 400, query);
});

test("comparison computes CI from complete feeds and isolates a repository that fails to load", async (t) => {
  const runs = ["success", "success", "success", "failure"].map((conclusion, n) => ({ headSha: "s" + n, status: "completed", conclusion }));
  const prs = runs.map(({ headSha }, n) => ({ number: n + 1, createdAt: ago(3), mergedAt: ago(1), mergeCommit: { oid: headSha } }));
  const source = (id, truncatedFeeds) => ({ id, repo: id, collect: { v2: async () => ({ load: async () => ({
    rows: runs.map(({ conclusion }, n) => ({ id: "pr-" + n, mergedAt: ago(1), ci: conclusion })), records: [], samples: [], prs, runs, truncatedFeeds,
  }) }) } });
  const broken = { id: "broken", repo: "broken", collect: { v2: async () => { throw new Error("offline"); } } };
  const { get } = await serve(t, createRepoRegistry([source("full"), source("cut", { prs: true, runs: true }), broken]));
  const [full, cut, failed] = (await get("/api/v2/repos/compare?target=90")).repos.map(({ metrics }) => metrics);
  assert.deepEqual([full.merged, full.ciSuccessRatePercent, full.sloBurnedPercent, full.activeWorkItems], [4, 75, 250, null]);
  for (const metrics of [cut, failed]) assert.ok(Object.values(metrics).every((value) => value === null));
});
