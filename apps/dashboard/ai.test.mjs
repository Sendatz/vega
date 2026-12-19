import { createHash } from "node:crypto";

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAI } from "./ai.mjs";
import { reasoningOptions } from "./reasoning.mjs";

const manual = {
  provider: "openai",
  model: "gpt-4.1-mini",
  summary: "manual",
  translation: "manual",
};
const local = { ...manual, provider: "ollama", model: "qwen3:8b" };
const titleRoute = { provider: process.platform === "darwin" ? "apple" : "ollama", model: process.platform === "darwin" ? "apple-intelligence" : "qwen3:8b", effort: "default" };
const titleDefault = { mode: "off", list: titleRoute, detail: titleRoute };
const bodyFromLegacy = (input) => ({
  summary: { mode: input.summary, provider: input.provider, model: input.model, effort: input.effort ?? "default" },
  translation: { mode: input.translation, provider: input.provider, model: input.model, effort: input.effort ?? "default" },
});
const settingsFromLegacy = (input, overrides = {}) => ({
  ...bodyFromLegacy(input),
  askProvider: "off",
  askModel: "",
  askEffort: "default",
  titleTranslation: titleDefault,
  hasKey: false,
  keyStatus: { openai: false, claude: false, gemini: false },
  ...overrides,
});
const article = {
  kind: "task",
  title: "Save changes",
  body: "Preserve TaskID #123.",
  operation: "summary",
};

function response(text) {
  return Response.json({
    status: "completed",
    output: [
      { type: "reasoning" },
      { type: "message", content: [{ type: "output_text", text }] },
    ],
  });
}

async function setup(t, env = {}, apple) {
  const parent = join(homedir(), ".cache", "svega");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, "dashboard-ai-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const request = t.mock.method(globalThis, "fetch", async () =>
    response("変更を保存します。"),
  );
  return { root, request, ai: createAI({ root, env }, apple) };
}

test("defaults never send data externally and key overrides disappear on restart", async (t) => {
  const { ai, root, request } = await setup(t);
  assert.deepEqual(await ai.settings(), settingsFromLegacy({ provider: titleRoute.provider, model: titleRoute.model, summary: "off", translation: "off" }));
  await assert.rejects(ai.generate({ ...article, operation: "translation" }));
  const saved = await ai.save({ ...manual, apiKey: "sk-memory-only" });
  assert.deepEqual(saved, settingsFromLegacy(manual, { hasKey: true, keyStatus: { openai: true, claude: false, gemini: false } }));
  assert.deepEqual(await ai.save({ ...saved, apiKey: "" }), saved);
  const restarted = createAI({ root, env: {} });
  assert.deepEqual(await restarted.settings(), settingsFromLegacy(manual));
  await assert.rejects(restarted.generate(article));
  assert.equal(request.mock.callCount(), 0);
  const [file] = await readdir(root, {
    recursive: true,
    withFileTypes: true,
  }).then((entries) => entries.filter((item) => item.isFile()));
  const path = join(file.parentPath, file.name);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { ...bodyFromLegacy(manual), askProvider: "off", askModel: "", askEffort: "default", titleTranslation: titleDefault });
});

test("reasoning options are model-specific, date-aware, and safe for custom IDs", () => {
  assert.deepEqual(reasoningOptions("openai", "gpt-5.4-mini"), ["none", "low", "medium", "high", "xhigh"]);
  assert.deepEqual(reasoningOptions("openai", "gpt-5.4-2026-12-14"), ["none", "low", "medium", "high", "xhigh"]);
  assert.deepEqual(reasoningOptions("openai", "gpt-5.4-mini-2026-12-14"), ["none", "low", "medium", "high", "xhigh"]);
  assert.deepEqual(reasoningOptions("claude", "claude-haiku-5-5"), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(reasoningOptions("gemini", "gemini-3.1-flash-lite"), ["minimal", "low", "medium", "high"]);
  assert.deepEqual(reasoningOptions("gemini", "gemini-2.5-flash"), []);
  assert.deepEqual(reasoningOptions("openai", "constructor"), []);
});

test("provider and model switches each require a separate opt-in to automatic generation", async (t) => {
  const { ai } = await setup(t);
  await ai.save(local);
  const automatic = { ...local, summary: "auto", translation: "auto" };
  assert.deepEqual(await ai.save(automatic), settingsFromLegacy(automatic));
  const changed = await ai.save({ ...automatic, model: "other" });
  assert.deepEqual(changed, settingsFromLegacy({ ...local, model: "other" }));
  const openai = await ai.save({
    ...automatic,
    model: "other",
    provider: "openai",
  });
  assert.deepEqual(openai, settingsFromLegacy({ ...manual, model: "other" }));
});

test("changing detail effort downgrades automatic operations and legacy saves preserve effort", async (t) => {
  const { ai } = await setup(t);
  await ai.save({ ...manual, provider: "openai", model: "gpt-5.4-mini", summary: "auto", translation: "auto", effort: "high" });
  const changed = await ai.save({ ...manual, provider: "openai", model: "gpt-5.4-mini", summary: "auto", translation: "auto", effort: "low" });
  assert.equal(changed.summary.mode, "manual");
  assert.equal(changed.translation.mode, "manual");
  const legacySave = await ai.save({ ...manual, provider: "openai", model: "gpt-5.4-mini", summary: "manual", translation: "manual" });
  assert.equal(legacySave.summary.effort, "low");
  assert.equal(legacySave.translation.effort, "low");
});

test("legacy title summary migrates off while body settings and Ask survive", async (t) => {
  const { root } = await setup(t);
  await mkdir(join(root, "ai"), { recursive: true });
  await writeFile(join(root, "ai", "settings.json"), JSON.stringify({ ...manual, summary: "manual", translation: "manual", askProvider: "ollama", askModel: "legacy-local", titleSummary: { mode: "auto" } }));
  const settings = await createAI({ root, env: { PLATFORM: process.platform } }).settings();
  assert.equal(settings.summary.mode, "manual");
  assert.equal(settings.translation.mode, "manual");
  assert.equal(settings.summary.provider, manual.provider);
  assert.equal(settings.translation.model, manual.model);
  assert.equal(settings.askModel, "legacy-local");
  assert.deepEqual(settings.titleTranslation, titleDefault);
});

test("title routes are independent, forward only title, and share canonical cache", async (t) => {
  const { ai, request } = await setup(t, { ANTHROPIC_API_KEY: "claude-key" });
  const titleTranslation = { mode: "list", list: { provider: "claude", model: "claude-haiku-5-5", effort: "low" }, detail: { provider: "claude", model: "claude-haiku-5-5", effort: "low" } };
  request.mock.mockImplementation(async () => Response.json({ content: [{ type: "text", text: "高速起動を追加" }], stop_reason: "end_turn" }));
  await ai.save({ ...manual, titleTranslation, keyChanges: { claude: "claude-key" } });
  await ai.generate({ kind: "task", title: "Add fast startup", body: "PRIVATE BODY MUST NOT BE SENT", operation: "list-title-translation", provider: "claude", model: "claude-haiku-5-5", effort: "low", mode: "auto" });
  const payload = JSON.parse(request.mock.calls[0].arguments[1].body);
  assert.deepEqual(JSON.parse(payload.messages[0].content), { title: "Add fast startup" });
  assert.match(payload.system, /翻訳/);
  const cached = await ai.generate({ kind: "task", title: "Add fast startup", body: "", operation: "detail-title-translation", provider: "claude", model: "claude-haiku-5-5", effort: "low", mode: "auto" });
  assert.equal(cached.cached, true);
  assert.equal(request.mock.callCount(), 1);
});

test("title operations reject stale mode and route before providers", async (t) => {
  const { ai, request } = await setup(t, { ANTHROPIC_API_KEY: "claude-key" });
  const route = { provider: "claude", model: "claude-haiku-5-5", effort: "low" };
  await ai.save({ ...manual, titleTranslation: { mode: "list", list: route, detail: route } });
  await assert.rejects(ai.generate({ kind: "task", title: "Fix startup", body: "", operation: "detail-title-translation", ...route, mode: "detail" }));
  await ai.save({ ...manual, titleTranslation: { mode: "detail", list: route, detail: route } });
  await assert.rejects(ai.generate({ kind: "task", title: "Fix startup", body: "", operation: "list-title-translation", ...route, mode: "list" }));
  assert.equal(request.mock.callCount(), 0);
});

test("invalid settings and generation inputs cannot start a request or change state", async (t) => {
  const { ai, request } = await setup(t);
  const config = await ai.save({ ...manual, apiKey: "sk-valid" });
  for (const invalid of [
    { provider: "other" },
    { model: "" },
    { model: "sk-accidental-paste" },
    { model: "https://example.com" },
    { model: "a".repeat(129) },
    { provider: "apple" },
    { ...local, model: "model:cloud" },
    { summary: true },
    { translation: "always" },
    { endpoint: "http://example.com" },
    { apiKey: "bad\nkey" },
    { apiKey: 1 },
    { clearKey: "yes" },
    { apiKey: "new", clearKey: true },
    { hasKey: "true" },
  ])
    await assert.rejects(ai.save({ ...manual, ...invalid }));
  assert.deepEqual(await ai.settings(), config);
  for (const invalid of [
    { kind: "commit" },
    { operation: "model" },
    { title: " " },
    { title: "x".repeat(1001) },
    { body: null },
    { body: "x".repeat(16001) },
    { model: "other" },
  ])
    await assert.rejects(ai.generate({ ...article, ...invalid }));
  await ai.save({ ...manual, clearKey: true });
  assert.equal((await ai.settings()).hasKey, false);
  await assert.rejects(ai.generate(article));
  assert.equal(request.mock.callCount(), 0);
});

test("OpenAI gets only the selected text with the effective key and private Responses settings", async (t) => {
  const { ai, request } = await setup(t, { OPENAI_API_KEY: "sk-env" });
  await ai.save({ ...manual, apiKey: "sk-user" });
  assert.deepEqual(await ai.generate(article), {
    text: "変更を保存します。",
    cached: false,
  });
  const [url, options] = request.mock.calls[0].arguments;
  assert.equal(url, "https://api.openai.com/v1/responses");
  assert.equal(options.method, "POST");
  assert.equal(options.redirect, "error");
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(
    new Headers(options.headers).get("authorization"),
    "Bearer sk-user",
  );
  const payload = JSON.parse(options.body);
  assert.equal(payload.store, false);
  assert.equal(payload.model, manual.model);
  assert.ok(payload.max_output_tokens > 0);
  assert.match(payload.instructions, /## 目的.*## 実際の影響.*## 注意点/s);
  assert.deepEqual(JSON.parse(payload.input), {
    kind: "task",
    title: article.title,
    body: article.body,
  });
  assert.equal((await ai.save({ ...manual, clearKey: true })).hasKey, true);
  await ai.generate({ ...article, operation: "translation" });
  const second = request.mock.calls[1].arguments[1];
  assert.equal(
    new Headers(second.headers).get("authorization"),
    "Bearer sk-env",
  );
  assert.match(JSON.parse(second.body).instructions, /識別子.*Markdown/s);
});

test("explicit effort reaches OpenAI, changes cache identity, and stays out of source input", async (t) => {
  const { ai, request } = await setup(t, { OPENAI_API_KEY: "sk-test" });
  await ai.save({ ...manual, model: "gpt-5.4-mini", effort: "high", askProvider: "openai", askModel: "gpt-5.4-nano", askEffort: "low" });
  await ai.generate(article);
  const payload = JSON.parse(request.mock.calls[0].arguments[1].body);
  assert.deepEqual(payload.reasoning, { effort: "high" });
  assert.deepEqual(JSON.parse(payload.input), { kind: article.kind, title: article.title, body: article.body });
  await ai.save({ ...manual, model: "gpt-5.4-mini", effort: "low", askProvider: "openai", askModel: "gpt-5.4-nano", askEffort: "low" });
  assert.equal((await ai.generate(article)).cached, false);
  await ai.ask("How slow was it?");
  const askPayload = JSON.parse(request.mock.calls[2].arguments[1].body);
  assert.deepEqual(askPayload.reasoning, { effort: "low" });
  assert.equal(askPayload.max_output_tokens, 2048);
  assert.equal(request.mock.calls[2].arguments[1].signal, request.mock.calls[2].arguments[1].signal);
});

test("Ollama uses only loopback and never receives the OpenAI key", async (t) => {
  const { ai, request } = await setup(t, { OPENAI_API_KEY: "sk-secret" });
  request.mock.mockImplementation(async () =>
    Response.json({
      choices: [{ message: { content: "保存" }, finish_reason: "stop" }],
    }),
  );
  await ai.save(local);
  assert.equal(
    (await ai.generate({ ...article, kind: "pr", body: "" })).text,
    "保存",
  );
  const [url, options] = request.mock.calls[0].arguments;
  assert.equal(url, "http://127.0.0.1:11434/v1/chat/completions");
  assert.equal(options.redirect, "error");
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(new Headers(options.headers).has("authorization"), false);
  assert.doesNotMatch(options.body, /sk-secret/);
  assert.equal(JSON.parse(options.body).model, local.model);
});

test("provider settings expose key status and clear individual overrides to env fallback", async (t) => {
  const { ai, request } = await setup(t, {
    ANTHROPIC_API_KEY: "claude-env",
    GOOGLE_API_KEY: "gemini-env",
  });
  const config = {
    ...manual,
    provider: "claude",
    model: "claude-sonnet-4-5",
    askProvider: "gemini",
    askModel: "gemini-2.5-flash",
  };
  const saved = await ai.save({ ...config, keyChanges: { claude: "claude-user" } });
  assert.deepEqual(saved.keyStatus, { openai: false, claude: true, gemini: true });
  request.mock.mockImplementation(async () => Response.json({ content: [{ type: "text", text: "要約" }], stop_reason: "end_turn" }));
  await ai.generate({ ...article, operation: "summary" });
  const [url, options] = request.mock.calls[0].arguments;
  assert.equal(url, "https://api.anthropic.com/v1/messages");
  assert.equal(new Headers(options.headers).get("x-api-key"), "claude-user");
  assert.equal(new Headers(options.headers).get("anthropic-version"), "2023-06-01");
  await ai.save({ ...config, keyChanges: { claude: null } });
  assert.equal((await ai.settings()).keyStatus.claude, true);
});

test("Claude and Gemini use their provider-specific effort wire fields", async (t) => {
  const { ai, request } = await setup(t, { ANTHROPIC_API_KEY: "claude-key", GEMINI_API_KEY: "gemini-key" });
  request.mock.mockImplementation(async () => Response.json({ content: [{ type: "text", text: "要約" }], stop_reason: "end_turn" }));
  await ai.save({ ...manual, provider: "claude", model: "claude-sonnet-5-5", effort: "max" });
  await ai.generate(article);
  let payload = JSON.parse(request.mock.calls[0].arguments[1].body);
  assert.deepEqual(payload.output_config, { effort: "max" });
  assert.deepEqual(payload.thinking, { type: "adaptive" });
  request.mock.mockImplementation(async () => Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "要約" }] } }] }));
  await ai.save({ ...manual, provider: "gemini", model: "gemini-4-neon", effort: "xhigh" });
  await ai.generate(article);
  payload = JSON.parse(request.mock.calls[1].arguments[1].body);
  assert.equal(payload.generationConfig.thinkingConfig.thinkingLevel, "XHIGH");
  assert.equal(payload.generationConfig.maxOutputTokens, 4096);
});

test("Gemini uses its fixed endpoint, encoded model path, and dedicated key header", async (t) => {
  const { ai, request } = await setup(t, { GEMINI_API_KEY: "gemini-key" });
  await ai.save({ ...manual, provider: "gemini", model: "gemini-model/v1", summary: "manual" });
  request.mock.mockImplementation(async () => Response.json({
    candidates: [{ finishReason: "STOP", content: { parts: [{ text: "要約" }] } }],
  }));
  await ai.generate({ ...article, operation: "summary" });
  const [url, options] = request.mock.calls[0].arguments;
  assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-model%2Fv1:generateContent");
  assert.equal(new Headers(options.headers).get("x-goog-api-key"), "gemini-key");
});

test("legacy local model prefills Ask and saved Ask off avoids fallback calls", async (t) => {
  const { ai, request } = await setup(t, { VEGA_LOCAL_MODEL: "local-model" });
  assert.equal((await ai.settings()).askProvider, "ollama");
  assert.equal((await ai.settings()).askModel, "local-model");
  await ai.save({ ...manual, askProvider: "off", askModel: "" });
  assert.equal(await ai.ask("how slow?"), "how slow?");
  assert.equal(request.mock.callCount(), 0);
  await ai.save({ ...manual, askProvider: "ollama", askModel: "local-model" });
  request.mock.mockImplementation(async () => Response.json({
    choices: [{ message: { content: "duration" }, finish_reason: "stop" }],
  }));
  assert.equal(await ai.ask("how slow?"), "リードタイム");
  assert.equal(request.mock.callCount(), 1);
});

test("review translation sends only the comment and rejects other review requests", async (t) => {
  const apple = t.mock.fn(async () => "`TaskID` を保持してください。");
  const { ai, root, request } = await setup(t, { OPENAI_API_KEY: "sk-test" }, apple);
  const review = { kind: "review", title: "", body: "Preserve `TaskID`.", operation: "translation" };
  await assert.rejects(ai.generate(review));
  await ai.save(manual);
  await ai.save({ ...manual, translation: "auto" });
  for (const change of [
    { body: " " }, { title: "Private task title" }, { operation: "summary" },
    { operation: "list-title-translation" }, { operation: "detail-title-translation" },
  ]) await assert.rejects(ai.generate({ ...review, ...change }));
  assert.equal(request.mock.callCount(), 0);
  await ai.generate({ ...review, mode: "auto" });
  assert.equal((await ai.generate(review)).cached, true);
  assert.equal(request.mock.callCount(), 1);
  const payload = JSON.parse(request.mock.calls[0].arguments[1].body);
  assert.deepEqual(JSON.parse(payload.input), { comment: review.body });
  assert.match(payload.instructions, /レビューコメントだけ.*識別子/);
  await ai.save({ ...manual, provider: "apple", model: "apple-intelligence" });
  assert.deepEqual(await ai.generate(review), { text: "`TaskID` を保持してください。", cached: false });
  assert.deepEqual(apple.mock.calls[0].arguments, [{ ...review, root }]);
});

test("Apple receives the cache root and shares the cache without network access", async (t) => {
  const apple = t.mock.fn(async () => "変更を保存します。");
  const { ai, root, request } = await setup(t, {}, apple);
  if (process.platform !== "darwin")
    await ai.save({
      ...manual,
      provider: "apple",
      model: "apple-intelligence",
      summary: "manual",
      translation: "manual",
    });
  else await ai.save({ ...manual, provider: "apple", model: "apple-intelligence" });
  await Promise.all([ai.generate(article), ai.generate(article)]);
  assert.deepEqual(apple.mock.calls[0].arguments, [{ ...article, root }]);
  assert.equal(apple.mock.callCount(), 1);
  assert.equal((await ai.generate(article)).cached, true);
  const config = await ai.settings();
  await ai.save({ ...config, titleTranslation: { mode: "detail", list: titleRoute, detail: { provider: "apple", model: "apple-intelligence", effort: "default" } } });
  await ai.generate({ ...article, operation: "detail-title-translation", provider: "apple", model: "apple-intelligence", effort: "default", mode: "auto" });
  assert.deepEqual(apple.mock.calls[1].arguments, [{ kind: "task", title: article.title, body: "", operation: "title-translation", root }]);
  assert.equal(request.mock.callCount(), 0);
});

test("simultaneous requests share a call and disk hits match only the same input and model", async (t) => {
  const env = { OPENAI_API_KEY: "sk-test" };
  const { ai, root, request } = await setup(t, env);
  await ai.save(manual);
  const results = await Promise.all([
    ai.generate(article),
    ai.generate(article),
  ]);
  assert.equal(results[0].text, results[1].text);
  assert.equal(request.mock.callCount(), 1);
  const restarted = createAI({ root, env });
  assert.deepEqual(await restarted.generate(article), {
    text: "変更を保存します。",
    cached: true,
  });
  for (const edit of [
    { title: "Edit" },
    { body: "" },
    { kind: "pr" },
    { operation: "translation" },
  ])
    assert.equal((await ai.generate({ ...article, ...edit })).cached, false);
  await ai.save({ ...manual, model: "another" });
  assert.equal((await ai.generate(article)).cached, false);
  await ai.save({ ...manual, summary: "off" });
  await assert.rejects(ai.generate(article));
  assert.equal(request.mock.callCount(), 6);
});

test("provider failures, incomplete output and timeouts stay private and can be retried", async (t) => {
  const { ai, request } = await setup(t, { OPENAI_API_KEY: "sk-private" });
  await ai.save(manual);
  for (const failure of [
    () => new Response("sk-private", { status: 401 }),
    () => {
      throw new DOMException("sk-private", "TimeoutError");
    },
    () => Response.json({ status: "incomplete", output: [] }),
    () => response("  "),
    () => response("sk-private"),
    () => response("x".repeat(1000000)),
  ]) {
    request.mock.mockImplementationOnce(failure);
    await assert.rejects(
      ai.generate(article),
      (error) => !String(error).includes("sk-private"),
    );
  }
  assert.equal((await ai.generate(article)).cached, false);
  assert.equal(request.mock.callCount(), 7);
});

test("switching settings during a cache lookup prevents a stale billable request", async (t) => {
  const { ai, request } = await setup(t, { OPENAI_API_KEY: "sk-test" });
  await ai.save(manual);
  const stale = ai.generate(article);
  const disabled = ai.save({ ...manual, summary: "off" });
  await assert.rejects(stale);
  await disabled;
  assert.equal(request.mock.callCount(), 0);
});

test("body operations use independent routes, providers, efforts, and cache identities", async (t) => {
  const env = { OPENAI_API_KEY: "openai-key", ANTHROPIC_API_KEY: "claude-key" };
  const { ai, request, root } = await setup(t, env);
  const routes = {
    summary: { mode: "manual", provider: "openai", model: "gpt-5.4-mini", effort: "high" },
    translation: { mode: "manual", provider: "claude", model: "claude-haiku-5-5", effort: "low" },
  };
  const saved = await ai.save(routes);
  assert.deepEqual(saved.summary, routes.summary);
  assert.deepEqual(saved.translation, routes.translation);
  request.mock.mockImplementation(async (url) => String(url).includes("anthropic")
    ? Response.json({ content: [{ type: "text", text: "翻訳" }], stop_reason: "end_turn" })
    : response("要約"));
  assert.deepEqual(await ai.generate({ ...article, operation: "summary" }), { text: "要約", cached: false });
  assert.deepEqual(await ai.generate({ ...article, operation: "translation" }), { text: "翻訳", cached: false });
  assert.equal(request.mock.calls[0].arguments[0], "https://api.openai.com/v1/responses");
  assert.equal(request.mock.calls[1].arguments[0], "https://api.anthropic.com/v1/messages");
  assert.deepEqual(JSON.parse(request.mock.calls[0].arguments[1].body).reasoning, { effort: "high" });
  assert.deepEqual(JSON.parse(request.mock.calls[1].arguments[1].body).output_config, { effort: "low" });
  assert.equal((await ai.generate({ ...article, operation: "summary" })).cached, true);
  assert.equal((await ai.generate({ ...article, operation: "translation" })).cached, true);
  assert.equal(request.mock.callCount(), 2);
  const automatic = {
    summary: { ...routes.summary, mode: "auto" },
    translation: { ...routes.translation, mode: "auto" },
  };
  await ai.save(automatic);
  const changed = await ai.save({
    summary: { ...automatic.summary, effort: "low" },
    translation: automatic.translation,
  });
  assert.equal(changed.summary.mode, "manual");
  assert.equal(changed.translation.mode, "auto");
  const restarted = await createAI({ root, env }).settings();
  assert.equal(restarted.summary.provider, "openai");
  assert.equal(restarted.summary.effort, "low");
  assert.equal(restarted.translation.provider, "claude");
  assert.equal(restarted.translation.mode, "auto");
});

test("legacy flat body settings keep their saved route when loaded and partial new routes cannot fall back to it", async (t) => {
  const { root, ai } = await setup(t);
  await mkdir(join(root, "ai"), { recursive: true });
  const legacy = { provider: "claude", model: "claude-haiku-5-5", effort: "high", summary: "auto", translation: "manual", askProvider: "ollama", askModel: "legacy-local" };
  await writeFile(join(root, "ai", "settings.json"), JSON.stringify(legacy));
  const upgraded = createAI({ root, env: { PLATFORM: process.platform } });
  const settings = await upgraded.settings();
  assert.deepEqual(settings.summary, { mode: "auto", provider: "claude", model: "claude-haiku-5-5", effort: "high" });
  assert.deepEqual(settings.translation, { mode: "manual", provider: "claude", model: "claude-haiku-5-5", effort: "high" });
  assert.equal(settings.askModel, "legacy-local");
  await assert.rejects(ai.save({
    provider: "openai",
    model: "gpt-4.1-mini",
    summary: { mode: "manual", model: "gpt-4.1-mini", effort: "default" },
    translation: { mode: "manual", provider: "openai", model: "gpt-4.1-mini", effort: "default" },
  }));
});

test("Markdown operations ignore old generated cache entries and cache the new response", async (t) => {
  const { ai, root, request } = await setup(t, { OPENAI_API_KEY: "sk-test" });
  await ai.save(manual);
  await mkdir(join(root, "ai"), { recursive: true });
  for (const operation of ["summary", "translation"]) {
    const input = { ...article, operation };
    const oldHash = createHash("sha256").update(JSON.stringify([manual.provider, manual.model, input])).digest("hex");
    await writeFile(join(root, "ai", oldHash + ".json"), JSON.stringify("古い結果"));
    assert.equal((await ai.generate(input)).cached, false);
    assert.equal((await ai.generate(input)).cached, true);
  }
  assert.equal(request.mock.callCount(), 2);
});

test("overall status bypasses an unavailable classifier", async (t) => {
  const { ai, request } = await setup(t, { VEGA_LOCAL_MODEL: "local-model" });
  request.mock.mockImplementation(async () => { throw new Error("unavailable"); });
  assert.equal(await ai.ask("今どんな感じ？"), "今どんな感じ？");
  assert.equal(request.mock.callCount(), 0);
  assert.equal(await ai.ask("how slow?"), "how slow?");
  assert.equal(request.mock.callCount(), 1);
});
