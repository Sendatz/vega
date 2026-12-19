import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collector, dashboard } from "./server.mjs";
import { createAnnotations, MAX_ANNOTATIONS } from "./annotations.mjs";
import { DEFAULT_REPO_SETTINGS, createRepoSettings, normalizeRepoSettings } from "./repo-settings.mjs";

const HOUR = 3_600_000;

async function scratch(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "dashboard-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fixture(t) {
  const root = await scratch(t);
  const repo = join(root, "repo");
  await mkdir(repo);
  execFileSync("git", ["init", "--quiet"], { cwd: repo });
  const key = createHash("sha256").update(await realpath(join(repo, ".git"))).digest("hex").slice(0, 12);
  const collect = await collector(repo, { SVEGA_CACHE_DIR: root, VEGA_OFFLINE: "1", VEGA_TRANSLATE: "0", PATH: process.env.PATH });
  const server = dashboard(collect);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const send = (path, method, body, headers = {}) =>
    fetch(base + path, {
      method,
      headers: { Origin: base, "Content-Type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
  return { base, root, repo, repoRoot: join(root, "repos", key), send };
}

test("settings start from defaults and merge partial patches without touching other fields", () => {
  assert.deepEqual(normalizeRepoSettings({}), DEFAULT_REPO_SETTINGS);
  const next = normalizeRepoSettings({ staleMinutes: 60, slo: { windowDays: 14, firstPassTarget: 80 } });
  assert.equal(next.staleMinutes, 60);
  assert.deepEqual(next.slo, { ciTarget: 99, cycleP95TargetMinutes: null, firstPassTarget: 80, windowDays: 14 });
  assert.equal(next.ciBranch, "main");
  assert.deepEqual(normalizeRepoSettings({ slo: { ciTarget: null } }, next).slo.ciTarget, null);
  assert.equal(DEFAULT_REPO_SETTINGS.slo.windowDays, 7);
});

test("settings reject every out of range or unknown value", () => {
  for (const bad of [
    { staleMinutes: 0 },
    { staleMinutes: 1.5 },
    { staleMinutes: "60" },
    { targetMergesPerDay: 0 },
    { targetMergesPerDay: -1 },
    { targetMergesPerDay: Infinity },
    { slo: { ciTarget: 49 } },
    { slo: { ciTarget: 101 } },
    { slo: { firstPassTarget: 0 } },
    { slo: { firstPassTarget: 101 } },
    { slo: { cycleP95TargetMinutes: 0 } },
    { slo: { windowDays: 0 } },
    { slo: { windowDays: 91 } },
    { slo: { windowDays: 1.5 } },
    { slo: { extra: 1 } },
    { slo: [] },
    { ciWorkflowName: "" },
    { ciWorkflowName: "   " },
    { ciBranch: 3 },
    { defaultStep: "2m" },
    { defaultStep: "toString" },
    { unknown: true },
    [],
  ])
    assert.throws(() => normalizeRepoSettings(bad), RangeError, JSON.stringify(bad));
  for (const good of [
    { slo: { ciTarget: 50, firstPassTarget: 1, cycleP95TargetMinutes: 0.5, windowDays: 90 } },
    { slo: { ciTarget: 100 } },
    { defaultStep: "15m" },
    { defaultStep: "auto" },
    { targetMergesPerDay: 0.5 },
  ])
    assert.doesNotThrow(() => normalizeRepoSettings(good), JSON.stringify(good));
});

test("the settings file survives a restart and a damaged field falls back to its default", async (t) => {
  const root = await scratch(t);
  const store = createRepoSettings({ root });
  await store.save({ staleMinutes: 90, ciBranch: "release" });
  assert.deepEqual(await createRepoSettings({ root }).get(), { ...DEFAULT_REPO_SETTINGS, staleMinutes: 90, ciBranch: "release" });
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(root, "dashboard-settings.json"), JSON.stringify({ staleMinutes: -4, ciBranch: "dev", slo: { windowDays: 500, ciTarget: 95 } }));
  const damaged = await store.get();
  assert.equal(damaged.staleMinutes, 1440);
  assert.equal(damaged.ciBranch, "dev");
  assert.deepEqual(damaged.slo, { ...DEFAULT_REPO_SETTINGS.slo, ciTarget: 95 });
});

test("repo settings API saves outside the repository and guards its writes", async (t) => {
  const { base, repo, repoRoot, send } = await fixture(t);
  const initial = await (await fetch(base + "/api/v2/repo-settings")).json();
  assert.deepEqual(initial, DEFAULT_REPO_SETTINGS);

  const saved = await send("/api/v2/repo-settings", "POST", { staleMinutes: 120, slo: { windowDays: 14 } });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).slo.windowDays, 14);
  assert.deepEqual(JSON.parse(await readFile(join(repoRoot, "dashboard-settings.json"), "utf8")).staleMinutes, 120);
  assert.deepEqual(await readdir(repo), [".git"]);
  assert.equal(execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repo }).toString(), "");
  assert.equal((await (await fetch(base + "/api/v2/repo-settings")).json()).staleMinutes, 120);

  for (const body of [{ staleMinutes: 0 }, { nope: 1 }, "{", "[]", "null"])
    assert.equal((await send("/api/v2/repo-settings", "POST", body)).status, 400, JSON.stringify(body));
  assert.equal((await send("/api/v2/repo-settings", "POST", {}, { Origin: "http://evil.example" })).status, 403);
  assert.equal((await fetch(base + "/api/v2/repo-settings", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } })).status, 403);
  assert.equal((await send("/api/v2/repo-settings", "POST", {}, { "Content-Type": "text/plain" })).status, 403);
  assert.equal((await send("/api/v2/repo-settings", "DELETE")).status, 405);
  assert.equal((await send("/api/v2/repo-settings", "PUT", {})).status, 405);
  assert.equal((await (await fetch(base + "/api/v2/repo-settings")).json()).staleMinutes, 120);
});

test("saved settings become the defaults of live, slo and meta and explicit params still win", async (t) => {
  const { base, send } = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  const get = async (path, headers) => fetch(base + path, { headers });
  const first = await get("/api/v2/live");
  const tag = first.headers.get("etag");
  assert.equal((await first.json()).staleMinutes, 1440);
  assert.equal((await get("/api/v2/live", { "If-None-Match": tag })).status, 304);

  t.mock.timers.tick(59_999);
  assert.equal((await get("/api/v2/live", { "If-None-Match": tag })).status, 304);

  t.mock.timers.tick(1);
  const nextMinute = await get("/api/v2/live", { "If-None-Match": tag });
  assert.equal(nextMinute.status, 200);
  assert.equal((await nextMinute.json()).staleMinutes, 1440);
  const currentTag = nextMinute.headers.get("etag");
  assert.ok(currentTag);
  assert.notEqual(currentTag, tag);
  assert.equal((await get("/api/v2/live", { "If-None-Match": currentTag })).status, 304);

  await send("/api/v2/repo-settings", "POST", {
    staleMinutes: 45,
    slo: { ciTarget: 95, windowDays: 3 },
    ciWorkflowName: "Build",
    ciBranch: "release",
    defaultStep: "1h",
  });
  const changed = await get("/api/v2/live", { "If-None-Match": currentTag });
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).staleMinutes, 45);
  assert.equal((await (await get("/api/v2/live?staleMinutes=10")).json()).staleMinutes, 10);

  const slo = await (await get("/api/v2/slo")).json();
  assert.deepEqual([slo.target, slo.windowDays, slo.ciWorkflowName, slo.ciBranch], [95, 3, "Build", "release"]);
  const override = await (await get("/api/v2/slo?target=90&windowDays=30")).json();
  assert.deepEqual([override.target, override.windowDays], [90, 30]);

  const meta = await (await get("/api/v2/meta")).json();
  assert.deepEqual(
    [meta.settings.ciWorkflowName, meta.settings.ciBranch, meta.settings.slo.windowDays, meta.settings.defaultStep],
    ["Build", "release", 3, "1h"],
  );
  const now = Date.now();
  const series = await (await get("/api/v2/series?from=" + (now - 6 * HOUR) + "&to=" + (now - 60_000))).json();
  assert.equal(series.stepMs, HOUR);
});

test("annotations are validated, filtered by overlap and stored outside the repository", async (t) => {
  const { base, repo, repoRoot, send } = await fixture(t);
  const list = async (query = "") => (await (await fetch(base + "/api/v2/annotations" + query)).json()).annotations;
  assert.deepEqual(await list(), []);

  const created = await send("/api/v2/annotations", "POST", { from: 1000, to: 2000, label: "  Manual restart  ", note: "paused the loop" });
  assert.equal(created.status, 201);
  const first = await created.json();
  assert.deepEqual(Object.keys(first).sort(), ["createdAt", "from", "id", "label", "note", "to"]);
  assert.equal(first.label, "Manual restart");
  assert.ok(Number.isSafeInteger(first.createdAt));
  const second = await (await send("/api/v2/annotations", "POST", { from: 5000, to: 6000, label: "later" })).json();
  assert.equal(second.note, "");

  assert.deepEqual((await list()).map((a) => a.id), [first.id, second.id]);
  assert.deepEqual((await list("?from=1500&to=1600")).map((a) => a.id), [first.id]);
  assert.deepEqual((await list("?from=2000&to=5000")).map((a) => a.id), [first.id, second.id]);
  assert.deepEqual((await list("?from=2001&to=4999")).map((a) => a.id), []);
  assert.deepEqual((await list("?from=5500")).map((a) => a.id), [second.id]);
  assert.deepEqual((await list("?to=999")).map((a) => a.id), []);
  assert.equal((await fetch(base + "/api/v2/annotations?from=abc")).status, 400);

  for (const body of [
    { from: 2, to: 1, label: "x" },
    { from: 1.5, to: 2, label: "x" },
    { from: 1, to: 2, label: "" },
    { from: 1, to: 2, label: "x".repeat(121) },
    { from: 1, to: 2, label: "x", note: "n".repeat(1001) },
    { from: 1, to: 2, label: "x", note: 5 },
    { from: 1, to: 2, label: "x", id: "forced" },
    { from: "1", to: 2, label: "x" },
  ])
    assert.equal((await send("/api/v2/annotations", "POST", body)).status, 400, JSON.stringify(body));
  assert.equal((await send("/api/v2/annotations", "POST", { from: 1, to: 2, label: "x".repeat(120), note: "n".repeat(1000) })).status, 201);

  assert.equal((await send("/api/v2/annotations", "POST", { from: 1, to: 2, label: "x" }, { Origin: "http://evil.example" })).status, 403);
  assert.equal((await send("/api/v2/annotations", "POST", { from: 1, to: 2, label: "x" }, { "Content-Type": "text/plain" })).status, 403);
  assert.equal((await send("/api/v2/annotations/" + first.id, "DELETE", undefined, { Origin: "http://evil.example" })).status, 403);
  assert.equal((await fetch(base + "/api/v2/annotations/" + first.id, { method: "DELETE" })).status, 403);
  assert.equal((await send("/api/v2/annotations/" + first.id, "POST", {})).status, 405);
  assert.equal((await send("/api/v2/annotations", "DELETE")).status, 405);
  assert.equal((await list()).length, 3);

  assert.deepEqual(await (await send("/api/v2/annotations/" + first.id, "DELETE")).json(), { deleted: first.id });
  assert.equal((await send("/api/v2/annotations/" + first.id, "DELETE")).status, 404);
  assert.equal((await list()).some((a) => a.id === first.id), false);

  assert.equal(JSON.parse(await readFile(join(repoRoot, "annotations.json"), "utf8")).length, 2);
  assert.deepEqual(await readdir(repo), [".git"]);
  assert.equal(execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repo }).toString(), "");
});

test("annotations stop at the entry limit instead of dropping older records", async (t) => {
  const root = await scratch(t);
  const store = createAnnotations({ root, now: () => 7 });
  await Promise.all(Array.from({ length: MAX_ANNOTATIONS }, (_, i) => store.create({ from: i, to: i, label: "n" + i })));
  assert.equal((await store.list()).length, MAX_ANNOTATIONS);
  await assert.rejects(store.create({ from: 0, to: 1, label: "over" }), /limit/);
  const [oldest] = await store.list();
  assert.equal(await store.remove(oldest.id), true);
  await store.create({ from: 0, to: 1, label: "fits now" });
  assert.equal((await store.list()).length, MAX_ANNOTATIONS);
});

test("the annotations endpoint reports a full store as a conflict", async (t) => {
  const { base, repoRoot, send } = await fixture(t);
  const { mkdir: mk, writeFile } = await import("node:fs/promises");
  await mk(repoRoot, { recursive: true });
  const entry = (i) => ({ id: "e" + i, from: i, to: i, label: "n", note: "", createdAt: 1 });
  await writeFile(join(repoRoot, "annotations.json"), JSON.stringify(Array.from({ length: MAX_ANNOTATIONS }, (_, i) => entry(i))));
  assert.equal((await send("/api/v2/annotations", "POST", { from: 1, to: 2, label: "x" })).status, 409);
  assert.equal((await (await fetch(base + "/api/v2/annotations")).json()).annotations.length, MAX_ANNOTATIONS);
});
