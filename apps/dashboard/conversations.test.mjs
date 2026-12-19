import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { collector, dashboard } from "./server.mjs";

const path = "/api/v2/conversations";
const taskId = "課題 / #1";
const query = "?taskId=" + encodeURIComponent(taskId);
const engine = "configured:openai:gpt-test:default";
const turn = { question: " 日本語？\n", answer: "  **回答**\n", sources: ["pr:123"], truncated: false };
const create = { id: null, taskId, version: 0, engine, turn };

async function start(t, cache, repo = process.cwd()) {
  const collect = await collector(repo, { ...process.env, SVEGA_CACHE_DIR: cache, VEGA_OFFLINE: "1" });
  const server = dashboard(collect, { prometheus: true });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const close = async () => {
    if (!server.listening) return;
    await new Promise((done) => server.close(done));
  };
  t.after(close);
  return {
    close,
    get: (suffix = "", headers) => fetch(origin + path + suffix, { headers }),
    post: (input, headers = {}, suffix = "") => fetch(origin + path + suffix, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: JSON.stringify(input),
    }),
    delete: (suffix) => fetch(origin + path + suffix, { method: "DELETE", headers: { origin } }),
  };
}

async function cacheDir(t) {
  const cache = await mkdtemp(join(tmpdir(), "vega-conversations-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  return cache;
}

test("offline HTTP persists scoped transcripts across restart and serializes conflicting revisions", async (t) => {
  const cache = await cacheDir(t);
  const api = await start(t, cache);
  const first = await api.post(create);
  assert.equal(first.status, 201);
  assert.equal(first.headers.get("cache-control"), "no-store");
  const summary = await first.json();
  const { id } = summary;
  assert.deepEqual(summary, { id, taskId, engine, version: 1, title: "日本語？", updatedAt: summary.updatedAt });
  const global = await api.post({ ...create, taskId: null, engine: "metrics" });
  assert.equal(global.status, 201);
  assert.deepEqual((await (await api.get()).json()).items, [await global.json()]);
  assert.deepEqual(await (await api.get(query)).json(), { items: [summary] });
  const second = await (await api.post(create)).json();
  assert.deepEqual((await (await api.get(query)).json()).items, [second, summary]);
  assert.equal((await api.get("/" + id)).status, 404);
  assert.equal((await api.get("/" + id + "?taskId=another")).status, 404);
  assert.equal((await api.post({ ...create, id, taskId: null, version: 1 })).status, 404);
  assert.equal((await api.post({ ...create, id, engine: "apple", version: 1 })).status, 409);
  assert.equal((await api.delete("/" + id + "?version=1")).status, 404);
  await api.close();

  const restarted = await start(t, cache);
  assert.deepEqual(await (await restarted.get("/" + id + query)).json(), { ...summary, turns: [turn] });
  const large = { question: "問".repeat(64000), answer: "答".repeat(64000), sources: [] };
  const update = { ...create, id, version: 1, turn: large };
  const conflicts = await Promise.all([restarted.post(update), restarted.post(update)]);
  assert.deepEqual(conflicts.map(({ status }) => status).sort(), [200, 409]);
  assert.equal((await restarted.delete("/" + id + query + "&version=1")).status, 409);
  assert.equal((await restarted.post(update)).status, 409);
  assert.deepEqual((await (await restarted.get("/" + id + query)).json()).turns, [turn, large]);
  const otherRepo = join(cache, "other");
  execFileSync("git", ["init", "-q", otherRepo]);
  const other = await start(t, cache, otherRepo);
  assert.deepEqual(await (await other.get(query)).json(), { items: [] });
  assert.deepEqual(await (await restarted.delete("/" + id + query + "&version=2")).json(), { deleted: true });
  await restarted.close();
  const final = await start(t, cache);
  assert.equal((await final.post({ ...update, version: 2 })).status, 404);
  assert.deepEqual(await (await final.get(query)).json(), { items: [second] });
});

test("HTTP rejects metadata injection and preserves malformed storage", async (t) => {
  const cache = await cacheDir(t);
  const api = await start(t, cache);
  for (const input of [
    { ...create, apiKey: "secret" },
    { ...create, turn: { ...turn, request: { apiKey: "secret" } } },
    { ...create, id: "../threads" },
    { ...create, version: 1 },
    { ...create, turn: { ...turn, truncated: "false" } },
  ]) {
    const response = await api.post(input);
    assert.equal(response.status, 400);
    assert.equal(await response.text(), "");
  }
  assert.equal((await api.get("/%2e%2e%2fthreads")).status, 400);
  assert.equal((await api.get(query + "&taskId=other")).status, 400);
  assert.equal((await api.get("?taskId=%ff")).status, 400);
  assert.equal((await api.post({ ...create, apiKey: "x".repeat(1400000) })).status, 400);
  assert.equal((await api.post(create, {}, query)).status, 400);
  assert.equal((await api.get("", { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await api.post(create, { origin: "https://example.org" })).status, 403);
  assert.equal((await api.post(create, { origin: "" })).status, 403);
  assert.deepEqual(await (await api.get(query)).json(), { items: [] });
  const first = await api.post(create);
  assert.equal(first.status, 201);
  const summary = await first.json();
  const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
  const key = createHash("sha256").update(resolve(common)).digest("hex").slice(0, 12);
  const store = join(cache, "repos", key, "conversations");
  const file = join(store, "threads.json");
  assert.equal((await stat(store)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), [{ ...summary, turns: [turn] }]);
  const malformed = JSON.stringify([{ ...summary, turns: [turn] }, { invalid: true }]);
  await writeFile(file, malformed);
  assert.equal((await api.post(create)).status, 503);
  assert.equal(await readFile(file, "utf8"), malformed);
});
