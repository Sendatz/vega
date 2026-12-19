import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { dashboard } from "./server.mjs";

test("loopback dashboard reads fresh data, serves local answers and rejects unsafe requests", async (t) => {
  let merged = 2;
  const server = dashboard(async (days) => ({
    days,
    current: { merged },
    previous: { merged: 1 },
    tasks: [],
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const get = (path, options) => fetch(base + path, options);
  for (const route of ["/", "/app.js", "/style.css"]) {
    const res = await get(route);
    assert.equal(res.status, 200);
    assert.match(
      res.headers.get("content-security-policy"),
      /frame-ancestors 'none'/,
    );
    await res.text();
  }
  const overview = async () => (await get("/api/overview?days=7")).json();
  assert.equal((await overview()).current.merged, 2);
  merged++;
  assert.equal((await overview()).current.merged, 3);
  const result = await (await get("/api/ask?q=あれからどうなった？")).json();
  assert.match(result.answer, /3/);
  assert.equal((await get("/api/overview?days=0")).status, 400);
  assert.equal((await get("/api/ask")).status, 400);
  assert.equal((await get("/server.mjs")).status, 404);
  assert.equal((await get("/api/overview", { method: "POST" })).status, 405);
  assert.equal(
    (await get("/api/overview", { headers: { origin: "https://example.org" } }))
      .status,
    403,
  );
  const req = request(base + "/", { headers: { host: "example.org" } });
  req.end();
  const [response] = await once(req, "response");
  assert.equal(response.statusCode, 403);
  response.resume();
});

import { classify } from "./intent.mjs";
test("local intent routing allows only known topics and needs explicit opt-in", async () => {
  const q = "どれくらい待つ？";
  let calls = 0;
  const mock = (content) => async () => {
    calls++;
    return Response.json({ choices: [{ message: { content } }] });
  };
  assert.equal(await classify(q, "", mock("duration")), q);
  assert.equal(calls, 0);
  assert.equal(await classify(q, "model", mock("duration")), "リードタイム");
  assert.equal(await classify(q, "model", mock("execute command")), q);
  assert.equal(
    await classify(q, "model", async () => {
      throw new Error();
    }),
    q,
  );
});

import { reconcileClosed } from "./server.mjs";
test("closed PRs leave the live queue without changing the stored task", () => {
  const item = {
    pr: 7,
    stage: "review-passed",
    updatedAt: "2026-12-01T00:00:00Z",
  };
  const closed = [{ number: 7, closedAt: "2026-12-02T00:00:00Z" }];
  const [row] = reconcileClosed([item], closed);
  assert.equal(item.stage, "review-passed");
  assert.equal(row.stage, "stopped");
  assert.equal(row.history[0].at, closed[0].closedAt);
  assert.equal(reconcileClosed([item], null)[0], item);
  assert.equal(
    reconcileClosed([{ ...item, updatedAt: "2026-12-03T00:00:00Z" }], closed)[0]
      .stage,
    "review-passed",
  );
});

test("settings and AI require an explicit matching origin, active mode and provider", async (t) => {
  let calls = 0;
  const collect = async () => ({});
  const config = {
    provider: "apple",
    model: "apple-intelligence",
    summary: "manual",
    translation: "off",
    effort: "default",
    titleTranslation: { mode: "list", list: { provider: "claude", model: "claude-haiku-5-5", effort: "low" }, detail: { provider: "claude", model: "claude-haiku-5-5", effort: "low" } },
  };
  collect.ai = {
    settings: async () => config,
    save: async () => config,
    generate: async () => {
      calls++;
      return { text: "要約" };
    },
  };
  collect.pr = async (number, quick) => ({ number, quick });
  const server = dashboard(collect);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const request = (path, body, origin) =>
    fetch(base + "/api/" + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(origin ? { Origin: origin } : {}),
      },
      body: JSON.stringify(body),
    });
  assert.equal((await request("settings", config)).status, 403);
  assert.deepEqual(
    await (await request("settings", config, base)).json(),
    config,
  );
  const args = {
    ...config,
    mode: "manual",
    kind: "task",
    title: "Test",
    body: "Text",
    operation: "summary",
  };
  assert.equal(
    (await request("generate", { ...args, mode: "auto" }, base)).status,
    409,
  );
  assert.equal(
    (await request("generate", { ...args, provider: "openai" }, base)).status,
    409,
  );
  assert.equal(
    (await request("generate", { ...args, body: "Z".repeat(120000) }, base))
      .status,
    400,
  );
  assert.equal(calls, 0);
  assert.equal((await request("generate", args, base)).status, 200);
  assert.equal(calls, 1);
  assert.equal((await request("generate", { ...args, effort: "high" }, base)).status, 409);
  const titleArgs = { ...args, operation: "list-title-translation", mode: "auto", provider: "claude", model: "claude-haiku-5-5", effort: "low", body: "" };
  assert.equal((await request("generate", { ...titleArgs, model: "claude-sonnet-5-5" }, base)).status, 409);
  assert.equal((await request("generate", { ...titleArgs, mode: "manual" }, base)).status, 409);
  assert.equal((await request("generate", { ...titleArgs, provider: "openai" }, base)).status, 409);
  assert.equal((await request("generate", { ...titleArgs, effort: "high" }, base)).status, 409);
  assert.equal(calls, 1);
  assert.equal((await request("generate", titleArgs, base)).status, 200);
  assert.equal(calls, 2);
  assert.deepEqual(
    await (await fetch(base + "/api/pr?number=17&quick=1")).json(),
    { number: 17, quick: true },
  );
  assert.equal((await fetch(base + "/api/pr?number=0")).status, 400);
});

test("POST Ask requires same-origin JSON and delegates to configured routing", async (t) => {
  let asks = 0;
  const collect = async () => ({ current: {} });
  collect.ai = {
    settings: async () => ({ askProvider: "off" }),
    ask: async (q) => { asks++; return q; },
  };
  collect.pr = async () => ({});
  const server = dashboard(collect);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const send = (headers = {}) => fetch(base + "/api/ask?q=slow&days=7", {
    method: "POST",
    headers: { Origin: base, "Content-Type": "application/json", ...headers },
    body: "{}",
  });
  assert.equal((await send()).status, 200);
  assert.equal(asks, 1);
  assert.equal((await send({ Origin: "http://example.com" })).status, 403);
  assert.equal((await send({ "Content-Type": "text/plain" })).status, 403);
  assert.equal(asks, 1);
});

test("allowedOrigins permits matching proxied host and origin while rejecting mismatches", async (t) => {
  const collect = async () => ({ current: { merged: 1 }, tasks: [] });
  collect.ai = {
    settings: async () => ({ askProvider: "off" }),
    ask: async (q) => q,
  };
  collect.pr = async () => ({});
  assert.throws(
    () => dashboard(collect, { allowedOrigins: "https://box.ts.net/path" }),
    RangeError,
  );
  const remoteOrigin = "https://box.tailnet.ts.net:4310";
  const server = dashboard(collect, { allowedOrigins: remoteOrigin });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  const raw = (method, path, headers = {}, body = "") =>
    new Promise((resolve, reject) => {
      const req = request(
        { hostname: "127.0.0.1", port, method, path, headers },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      if (body) req.write(body);
      req.end();
    });
  assert.equal(
    await raw("GET", "/", { host: "box.tailnet.ts.net:4310" }),
    200,
  );
  assert.equal(
    await raw(
      "POST",
      "/api/ask?q=slow&days=7",
      {
        host: "box.tailnet.ts.net:4310",
        origin: remoteOrigin,
        "content-type": "application/json",
      },
      "{}",
    ),
    200,
  );
  assert.equal(
    await raw(
      "POST",
      "/api/ask?q=slow&days=7",
      {
        host: "box.tailnet.ts.net:4310",
        origin: "http://127.0.0.1:" + port,
        "content-type": "application/json",
      },
      "{}",
    ),
    403,
  );
  assert.equal(
    await raw("GET", "/", { host: "other.tailnet.ts.net:4310" }),
    403,
  );
});

test("live events share file polling, detect atomic replacement, and stop on disconnect", { timeout: 10000 }, async (t) => {
  const { mkdtemp, rename, rm, utimes, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { setTimeout: delay } = await import("node:timers/promises");
  const { evidenceStamp } = await import("./live-events.mjs");
  const root = await mkdtemp(join(tmpdir(), "vega-events-"));
  const work = join(root, "work.json");
  const verdicts = join(root, "verdicts.json");
  const economics = join(root, "economics.jsonl");
  const timestamp = new Date("2026-01-01T00:00:00Z");
  await writeFile(work, "private-work");
  await utimes(work, timestamp, timestamp);

  let polls = 0;
  const collect = async () => ({});
  collect.liveStamp = async () => {
    polls++;
    return (await Promise.all([work, verdicts, economics].map(evidenceStamp))).join("|");
  };
  const server = dashboard(collect).listen(0, "127.0.0.1");
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true });
  });
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/api/v2/stream";
  assert.equal((await fetch(url, { headers: { Origin: "https://example.org" } })).status, 403);
  assert.equal((await fetch(url, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal((await fetch(url, { method: "POST" })).status, 405);

  async function connect() {
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    assert.match(response.headers.get("content-type"), /^text\/event-stream/);
    const reader = response.body.getReader();
    let buffer = "";
    return {
      close: () => reader.cancel(),
      async next() {
        while (!buffer.includes("event: invalidate\ndata: {}\n\n")) {
          const { done, value } = await reader.read();
          assert.equal(done, false);
          buffer += Buffer.from(value).toString();
        }
        const end = buffer.indexOf("data: {}\n\n") + "data: {}\n\n".length;
        assert.doesNotMatch(buffer, /private-|work\.json|verdicts\.json|economics\.jsonl/);
        buffer = buffer.slice(end);
      },
    };
  }

  const first = await connect();
  await first.next();
  const second = await connect();
  assert.equal(polls, 1);
  const replacement = join(root, "replacement");
  await writeFile(replacement, "private-next");
  await utimes(replacement, timestamp, timestamp);
  await rename(replacement, work);
  await Promise.all([first.next(), second.next()]);
  await first.close();
  await writeFile(verdicts, "private-verdict");
  await second.next();
  await writeFile(economics, "private-economics");
  await second.next();
  await second.close();
  const finalPolls = polls;
  await delay(1200);
  assert.equal(polls, finalPolls);
});

test("POST Ask summarizes the selected period and current work for conversational questions", async (t) => {
  const collect = async () => ({
    current: { merged: 7, firstPass: 80, firstPassed: 4, firstTotal: 5 },
    previous: { merged: 5 },
    health: { wip: { total: 4, measured: 3, stale: 2 } },
    ci: { success: 6, failed: 1, pending: 0 },
  });
  const server = dashboard(collect).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const send = async (question) => {
    const response = await fetch(base + "/api/ask?" + new URLSearchParams({ q: question, days: "7" }), {
      method: "POST",
      headers: { Origin: base, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  for (const question of ["今どんな感じ？", " 今　どう？！ ", "今どんな状況？", "全体の調子は？", "進み具合は？", "ざっくり教えて", "How's it going?", "What's the overall status?"]) {
    const { answer, sources } = await send(question);
    assert.match(answer, /選択期間.*マージ.*7\s*件.*前期間.*5\s*件/, question);
    assert.match(answer, /現在.*未完了.*4\s*件.*24時間以上.*2\s*件/, question);
    assert.match(answer, /初回合格率.*80%/, question);
    assert.ok(sources.some((source) => source.includes("GitHub")), question);
    assert.ok(sources.includes("#health"), question);
  }
  assert.match((await send("CI の状況は？")).answer, /CIは成功 6 件/);
  assert.match((await send("task-123 は今どんな感じ？")).answer, /task-123/);
  assert.match((await send("コストは今どう？")).answer, /コスト情報/);
  assert.match((await send("最近の天気の状況は？")).answer, /たとえば.*CI/);
});
