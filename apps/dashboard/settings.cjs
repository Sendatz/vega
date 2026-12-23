const test = require("node:test");
const assert = require("node:assert/strict");
const { startDashboard, open } = require("./browser-fixture.cjs");

const nav = (page) => page.getByRole("navigation", { name: "設定の章" });
const stored = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("vega.prefs.v1") ?? "{}"));

test("settings has five chapters with scope chips and the keyboard shortcut opens it", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/overview");
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.getByRole("heading", { name: "現在" }).waitFor();
  await page.keyboard.press("Control+,");
  await page.waitForFunction(() => location.hash.startsWith("#/settings"));
  assert.deepEqual(await nav(page).getByRole("link").allInnerTexts(), ["表示", "指標と目標", "AI", "接続", "データとプライバシー"]);
  assert.equal(await page.getByRole("toolbar", { name: "表示条件" }).count(), 0, "the context bar belongs to the data screens");
  const scopes = {
    "表示": ["このブラウザー"],
    "指標と目標": ["このリポジトリ"],
    "AI": ["このリポジトリ"],
    "接続": ["このサーバー（再起動まで）", "環境変数"],
    "データとプライバシー": ["このサーバー（再起動まで）", "環境変数"],
  };
  for (const [chapter, chips] of Object.entries(scopes)) {
    await nav(page).getByRole("link", { name: chapter, exact: true }).click();
    await page.getByRole("heading", { name: chapter, exact: true, level: 2 }).waitFor();
    for (const chip of chips) assert.ok((await page.locator(".chapter-head .badge.scope").allInnerTexts()).includes(chip), chapter + " " + chip);
  }
  assert.deepEqual(errors, []);
});

test("display chapter applies instantly and survives a reload", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/settings?chapter=display");
  await page.getByRole("radio", { name: "ダーク" }).click();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
  await page.getByRole("radio", { name: "UTC" }).click();
  await page.getByRole("radio", { name: "コンパクト" }).click();
  await page.getByLabel("既定の自動更新").selectOption("30");
  await page.getByRole("radiogroup", { name: "作業履歴の並び順" }).getByRole("radio", { name: "古い順" }).click();
  await page.getByRole("radiogroup", { name: "タスクの内容の初期表示" }).getByRole("radio", { name: "折りたたむ" }).click();
  const prefs = await stored(page);
  assert.equal(prefs.theme, "dark");
  assert.equal(prefs.timezone, "UTC");
  assert.equal(prefs.density, "compact");
  assert.equal(prefs.refresh, 30);
  assert.equal(prefs.drawerDisplay.historyOrder, "oldest");
  assert.equal(prefs.drawerDisplay.task, "collapsed");
  assert.equal(await page.getByRole("button", { name: "保存" }).count(), 0, "display settings have no save step");
  await page.goto(f.base + "#/analytics");
  const requests = [];
  page.on("request", (r) => requests.push(r.url()));
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll("section.chart-frame [data-echart] canvas").length >= 3);
  assert.ok(requests.some((u) => u.includes("/api/v2/series") && u.includes("tzOffsetMin=0")), "UTC offset is sent with series requests");
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
});

test("metrics chapter changes thresholds and targets everywhere", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/settings?chapter=metrics");
  await page.getByLabel("滞留しきい値（時間）").fill("6");
  await page.getByLabel("目標ペース（件/日）").fill("50");
  await page.getByLabel("CI SLO の目標").fill("95");
  await page.getByLabel("SLO の評価窓（日）").fill("14");
  const posted = page.waitForResponse((r) => r.url().endsWith("/api/v2/repo-settings") && r.request().method() === "POST" && r.request().postDataJSON().defaultStep === "1h");
  await page.getByLabel("既定の粒度").selectOption("1h");
  assert.equal((await posted).status(), 200);
  await page.getByText("30 日換算 1,500 件").waitFor();
  const prefs = await stored(page);
  assert.deepEqual(prefs.metrics, { staleHours: 6, targetPerDay: 50, sloTarget: 95, sloWindowDays: 14, defaultStep: "1h", notificationsEnabled: false });
  const server = await (await fetch(f.base + "api/v2/repo-settings")).json();
  assert.deepEqual(
    { staleMinutes: server.staleMinutes, targetMergesPerDay: server.targetMergesPerDay, ciTarget: server.slo.ciTarget, windowDays: server.slo.windowDays, defaultStep: server.defaultStep },
    { staleMinutes: 360, targetMergesPerDay: 50, ciTarget: 95, windowDays: 14, defaultStep: "1h" },
  );
  await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("link", { name: "概要" }).click();
  const attention = page.locator("[data-attention=stale]");
  await page.waitForFunction(() => /6時間以上の滞留/.test(document.querySelector("[data-attention=stale]")?.innerText ?? ""));
  assert.match(await attention.innerText(), /6時間以上の滞留[\s\S]*2/);
  assert.match(await page.locator("[data-kpi=throughput]").innerText(), /目標 50 件\/日/);
  await page.locator("[data-attention=budget]").getByText(/直近14日/).waitFor();
  await page.goto(f.base + "?refresh=0#/analytics");
  await page.waitForFunction(() => document.querySelectorAll("section.chart-frame [data-echart] canvas").length >= 3);
  assert.equal(await page.getByLabel("粒度").inputValue(), "1h");
});

test("AI chapter saves one row at a time without disclosure panels or discard dialogs", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/settings?chapter=ai");
  let dialogs = 0;
  page.on("dialog", () => dialogs++);
  const rows = page.locator("[data-ai-row]");
  await rows.first().waitFor();
  assert.equal(await rows.count(), 6);
  assert.deepEqual(await rows.evaluateAll((nodes) => nodes.map((row) => row.dataset.aiRow)), ["title-scope", "title-list", "title-detail", "body-summary", "body-translation", "ask"]);
  assert.deepEqual(await page.locator("[data-ai-row] .ai-row-head .badge").allInnerTexts(), ["オフ", "オフ", "オフ", "オフ", "オフ", "オフ"], "inactive AI rows do not imply active transmission");
  assert.equal(await page.locator(".chapter details").count(), 0, "no nested disclosure panels");
  const saves = page.getByRole("button", { name: /を保存$/ });
  assert.equal(await saves.count(), 6);
  for (let i = 0; i < 6; i++) assert.equal(await saves.nth(i).isDisabled(), true);
  const ask = page.locator("[data-ai-row=ask]");
  const askCopy = await ask.innerText();
  assert.match(askCopy, /Apple Intelligence/);
  assert.match(askCopy, /モデル欄/);
  assert.match(askCopy, /直近のやり取り/);
  assert.match(askCopy, /開発データやタスク情報・作業履歴は既定で含まれます/);
  assert.match(askCopy, /API 利用料/);
  assert.match(askCopy, /オフでも利用可能な Apple Intelligence は使えます/);
  await ask.getByLabel("Ask Vega 接続先").selectOption("openai");
  assert.equal(await ask.getByRole("button", { name: /を保存$/ }).isDisabled(), false);
  assert.equal(await page.locator("[data-ai-row=body-summary]").getByRole("button", { name: /を保存$/ }).isDisabled(), true, "other rows stay untouched");
  await ask.getByText("OpenAI API に外部送信").waitFor();
  await ask.getByLabel("Ask Vega モデル").selectOption("gpt-5.4-mini");
  await nav(page).getByRole("link", { name: "接続" }).click();
  await page.getByRole("heading", { name: "接続", level: 2 }).waitFor();
  assert.equal(await page.getByText("変更を破棄しますか").count(), 0);
  await nav(page).getByRole("link", { name: "AI" }).click();
  await page.locator("[data-ai-row=ask]").getByLabel("Ask Vega 接続先").selectOption("openai");
  await page.locator("[data-ai-row=ask]").getByLabel("Ask Vega モデル").selectOption("gpt-5.4-mini");
  await page.locator("[data-ai-row=ask]").getByRole("button", { name: /を保存$/ }).click();
  await page.locator("[data-ai-row=ask]").getByText("保存しました").waitFor();
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].askProvider, "openai");
  assert.equal(f.writes[0].askModel, "gpt-5.4-mini");
  assert.equal(f.writes[0].summary.provider, "apple");
  const scope = page.locator("[data-ai-row=title-scope]");
  await scope.getByLabel("タイトル翻訳の対象", { exact: true }).selectOption("list");
  await scope.getByRole("button", { name: /を保存$/ }).click();
  await scope.getByText("保存しました").waitFor();
  assert.equal(f.writes[1].titleTranslation.mode, "list");
  assert.equal(f.writes[1].askProvider, "openai", "the earlier row stays saved");
  assert.equal(dialogs, 0);
});

test("body summary and translation rows keep independent drafts, saves, privacy, and reload state", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/settings?chapter=ai");
  const summary = page.locator("[data-ai-row=body-summary]");
  const translation = page.locator("[data-ai-row=body-translation]");
  await summary.getByLabel("本文の要約の実行方法").selectOption("manual");
  await summary.getByLabel("本文の要約 接続先").selectOption("openai");
  await summary.getByLabel("本文の要約 モデル").selectOption("gpt-5.4-mini");
  await summary.getByLabel("本文の要約 の推論量").selectOption("high");
  await translation.getByLabel("本文の翻訳の実行方法").selectOption("manual");
  await translation.getByLabel("本文の翻訳 接続先").selectOption("ollama");
  await translation.getByLabel("本文の翻訳 モデル").selectOption("qwen3:4b");
  await translation.getByRole("button", { name: /を保存$/ }).click();
  await translation.getByText("保存しました").waitFor();
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].summary.mode, "off", "the unsaved summary draft is not written with its sibling");
  assert.equal(f.writes[0].summary.provider, "apple");
  assert.equal(f.writes[0].translation.mode, "manual");
  assert.equal(f.writes[0].translation.provider, "ollama");
  assert.equal(await summary.getByLabel("本文の要約の実行方法").inputValue(), "manual");
  assert.equal(await summary.getByLabel("本文の要約 接続先").inputValue(), "openai");
  assert.equal(await summary.getByLabel("本文の要約 モデル").inputValue(), "gpt-5.4-mini");
  assert.equal(await summary.getByLabel("本文の要約 の推論量").inputValue(), "high");
  await summary.getByText("OpenAI API に外部送信").waitFor();
  await translation.getByText("端末内で処理").waitFor();
  await summary.getByRole("button", { name: /を保存$/ }).click();
  await summary.getByText("保存しました").waitFor();
  assert.equal(f.writes.length, 2);
  assert.deepEqual(f.writes[1].summary, { mode: "manual", provider: "openai", model: "gpt-5.4-mini", effort: "high" });
  assert.deepEqual(f.writes[1].translation, { mode: "manual", provider: "ollama", model: "qwen3:4b", effort: "default" });
  await page.reload();
  await page.locator("[data-ai-row=body-summary]").waitFor();
  assert.equal(await summary.getByLabel("本文の要約の実行方法").inputValue(), "manual");
  assert.equal(await summary.getByLabel("本文の要約 接続先").inputValue(), "openai");
  assert.equal(await summary.getByLabel("本文の要約 モデル").inputValue(), "gpt-5.4-mini");
  assert.equal(await summary.getByLabel("本文の要約 の推論量").inputValue(), "high");
  assert.equal(await translation.getByLabel("本文の翻訳の実行方法").inputValue(), "manual");
  assert.equal(await translation.getByLabel("本文の翻訳 接続先").inputValue(), "ollama");
  assert.equal(await translation.getByLabel("本文の翻訳 モデル").inputValue(), "qwen3:4b");
  await nav(page).getByRole("link", { name: "データとプライバシー" }).click();
  const inventory = await page.locator(".send-list li").allInnerTexts();
  assert.match(inventory[2], /本文の要約[\s\S]*OpenAI API に送信/);
  assert.match(inventory[3], /本文の AI 翻訳[\s\S]*端末内/);
});

test("title scope saves only the scope while unrelated route drafts stay local", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/settings?chapter=ai");
  const scope = page.locator("[data-ai-row=title-scope]");
  const list = page.locator("[data-ai-row=title-list]");
  const detail = page.locator("[data-ai-row=title-detail]");
  await scope.getByLabel("タイトル翻訳の対象", { exact: true }).selectOption("list");
  await scope.getByRole("button", { name: /を保存$/ }).click();
  await scope.getByText("保存しました").waitFor();
  await detail.getByLabel("タイトル翻訳（詳細） 接続先").selectOption("openai");
  await list.getByLabel("タイトル翻訳（一覧） 接続先").selectOption("claude");
  await list.getByRole("button", { name: /を保存$/ }).click();
  await list.getByText("保存しました").waitFor();
  assert.equal(f.writes.at(-1).titleTranslation.detail.provider, "ollama", "the unsaved detail draft is not written");
  assert.equal(await detail.getByLabel("タイトル翻訳（詳細） 接続先").inputValue(), "openai", "the detail draft survives its sibling save");
  await scope.getByLabel("タイトル翻訳の対象", { exact: true }).selectOption("detail");
  const disclosure = await scope.innerText();
  assert.match(disclosure, /一覧は原文/);
  assert.match(disclosure, /保存済みの Ollama（qwen3:8b）/);
  assert.doesNotMatch(disclosure, /OpenAI API/, "the scope preview ignores the unsaved detail draft");
  await scope.getByRole("button", { name: /を保存$/ }).click();
  await scope.getByText("保存しました").waitFor();
  assert.equal(f.writes.at(-1).titleTranslation.list.provider, "claude");
  assert.equal(f.writes.at(-1).titleTranslation.detail.provider, "ollama", "saving the shared scope does not write route drafts");
});

test("saved OpenAI list route stays off until scope save and is disclosed before saving", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/settings?chapter=ai");
  const generateRequests = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/generate")) generateRequests.push(request.url());
  });
  const scope = page.locator("[data-ai-row=title-scope]");
  const list = page.locator("[data-ai-row=title-list]");
  const detail = page.locator("[data-ai-row=title-detail]");
  await list.getByLabel("タイトル翻訳（一覧） 接続先").selectOption("openai");
  await list.getByLabel("タイトル翻訳（一覧） モデル").selectOption("gpt-5.4-mini");
  assert.match(await list.innerText(), /対象を保存するまで送信しません/);
  await detail.getByLabel("タイトル翻訳（詳細） モデル", { exact: true }).selectOption("qwen3:4b");
  assert.match(await detail.innerText(), /対象を保存するまで送信しません/);
  await detail.getByRole("button", { name: /を保存$/ }).click();
  await detail.getByText("保存しました").waitFor();
  assert.equal(f.writes.at(-1).titleTranslation.mode, "off");
  assert.equal(f.writes.at(-1).titleTranslation.list.provider, "ollama", "the unsaved list draft is not written");
  assert.equal(f.writes.at(-1).titleTranslation.detail.model, "qwen3:4b");
  assert.equal(await list.getByLabel("タイトル翻訳（一覧） 接続先").inputValue(), "openai", "the list draft survives its sibling save");
  await list.getByRole("button", { name: /を保存$/ }).click();
  await list.getByText("保存しました").waitFor();
  assert.equal(f.writes.at(-1).titleTranslation.mode, "off");
  assert.equal(f.writes.at(-1).titleTranslation.list.provider, "openai");
  assert.equal(f.writes.at(-1).titleTranslation.list.model, "gpt-5.4-mini");
  assert.equal(f.writes.at(-1).titleTranslation.detail.model, "qwen3:4b");
  assert.equal(await list.locator(".ai-row-head .badge").innerText(), "オフ");
  await page.reload();
  await page.locator("[data-ai-row=title-scope]").waitFor();
  await page.goto(f.base + "?refresh=0#/tasks");
  await page.locator("[data-task-row]").first().waitFor();
  await page.waitForLoadState("networkidle");
  assert.deepEqual(generateRequests, [], "the saved OpenAI route is not used while the scope is off");
  await page.goto(f.base + "?refresh=0#/settings?chapter=ai");
  await page.locator("[data-ai-row=title-scope]").waitFor();
  await scope.getByLabel("タイトル翻訳の対象", { exact: true }).selectOption("list");
  const copy = await scope.innerText();
  assert.match(copy, /一覧と詳細/);
  assert.match(copy, /OpenAI API/);
  assert.match(copy, /gpt-5\.4-mini/);
  assert.match(copy, /外部送信/);
  assert.match(copy, /詳細/);
  assert.match(copy, /Ollama/);
  assert.match(copy, /qwen3:4b/);
  assert.match(copy, /端末内/);
  assert.equal(f.writes.length, 2, "choosing a scope does not save it");
  assert.deepEqual(generateRequests, [], "no title is sent while the saved scope is off");
  await scope.getByRole("button", { name: /を保存$/ }).click();
  await scope.getByText("保存しました").waitFor();
  assert.equal(f.writes.length, 3);
  assert.equal(f.writes[2].titleTranslation.mode, "list");
  assert.equal(f.writes[2].titleTranslation.list.model, "gpt-5.4-mini");
  assert.equal(f.writes[2].titleTranslation.detail.model, "qwen3:4b");
});

test("inspector executes body summary and translation through their independent routes", async (t) => {
  const generated = [];
  const route = { provider: "ollama", model: "qwen3:8b", effort: "default" };
  const config = {
    summary: { mode: "auto", provider: "openai", model: "gpt-5.4-mini", effort: "high" },
    translation: { mode: "auto", provider: "claude", model: "claude-haiku-5-5", effort: "low" },
    askProvider: "off",
    askModel: "",
    askEffort: "default",
    titleTranslation: { mode: "off", list: { ...route }, detail: { ...route } },
    keyStatus: { openai: true, claude: true, gemini: false },
  };
  const ai = {
    settings: async () => config,
    save: async () => config,
    generate: async (input) => {
      generated.push(input);
      return { text: input.operation + " text" };
    },
  };
  const f = await startDashboard(t, { ai });
  const page = await open(f, "#/tasks?task=task-2");
  const pane = page.getByRole("complementary", { name: "タスク詳細" });
  await pane.waitFor();
  await pane.getByRole("radio", { name: "内容" }).click();
  await pane.getByText("summary text").waitFor();
  await pane.getByText("translation text").waitFor();
  const requests = generated.map(({ operation, provider, model, effort, mode }) => ({ operation, provider, model, effort, mode }));
  assert.deepEqual(requests.sort((a, b) => a.operation.localeCompare(b.operation)), [
    { operation: "summary", provider: "openai", model: "gpt-5.4-mini", effort: "high", mode: "auto" },
    { operation: "translation", provider: "claude", model: "claude-haiku-5-5", effort: "low", mode: "auto" },
  ]);
});

test("connections chapter saves keys per row and only reports status", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/settings?chapter=connections");
  const openai = page.locator("[data-ai-row=key-openai]");
  await openai.getByText("未設定").waitFor();
  assert.match(await page.locator("[data-ai-row=key-claude]").innerText(), /未設定/);
  assert.equal(await openai.getByRole("button", { name: /を保存$/ }).isDisabled(), true);
  assert.equal(await openai.getByRole("link", { name: /キーの管理画面/ }).getAttribute("href"), "https://platform.openai.com/api-keys");
  await openai.getByLabel("OpenAI API の API キー").fill("sk-test-123");
  await openai.getByRole("button", { name: /を保存$/ }).click();
  await openai.getByText("登録済み").first().waitFor();
  assert.deepEqual(f.writes.at(-1).keyChanges, { openai: "sk-test-123" });
  assert.equal(await openai.getByLabel("OpenAI API の API キー").inputValue(), "", "the key is not kept in the page");
  assert.match(await page.locator("[data-ai-row=key-gemini]").innerText(), /未設定/);
  await openai.getByRole("button", { name: "キーを削除" }).click();
  await openai.getByText("未設定").first().waitFor();
  assert.deepEqual(f.writes.at(-1).keyChanges, { openai: null });
  await page.getByText("サーバーのメモリだけに保持").waitFor();
});

test("data and privacy chapter is read only and lists what leaves the machine", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/settings?chapter=privacy");
  await page.getByText("データソース").waitFor();
  assert.equal(await page.locator(".chapter input, .chapter select, .chapter textarea").count(), 0);
  const inventory = await page.locator(".send-list li").allInnerTexts();
  assert.equal(inventory.length, 5);
  assert.ok(inventory.every((line) => /送信しない|端末内/.test(line)), inventory.join("|"));
  await page.getByText("fixture/repo").first().waitFor();
});

test("settings keeps all chapters and touch controls in view on narrow screens", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/settings", { hasTouch: true });
  await nav(page).waitFor();
  for (const width of [320, 390, 720, 768, 1024]) {
    await page.setViewportSize({ width, height: 844 });
    for (const link of await nav(page).getByRole("link").all()) {
      const label = await link.innerText();
      await link.click();
      await page.getByRole("heading", { level: 2, name: label, exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, width + " " + label);
      const clipped = await page.locator(".settings-nav a, .top-bar a, .top-bar button, .chapter button, .chapter input, .chapter select").evaluateAll((controls) =>
        controls.filter((el) => {
          const rect = el.getBoundingClientRect();
          return rect.height < 44 || rect.left < 0 || rect.right > innerWidth;
        }).map((el) => el.getAttribute("aria-label") ?? el.innerText));
      assert.deepEqual(clipped, [], width + " " + label);
    }
  }
});

test("quick display menu closes on navigation and keeps the analysis range through settings", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics?last=360&step=1h");
  await page.getByRole("button", { name: "表示", exact: true }).click();
  await page.getByRole("link", { name: "すべての設定を開く" }).click();
  await nav(page).waitFor();
  assert.equal(await page.getByRole("dialog", { name: "表示の設定" }).count(), 0);
  await nav(page).getByRole("link", { name: "指標と目標" }).press("Enter");
  await page.waitForSelector("#chapter-title:focus");
  const input = page.getByLabel("SLO の評価窓（日）");
  await input.fill("91");
  assert.match(await input.evaluate((el) => document.getElementById(el.getAttribute("aria-describedby")).textContent), /1〜90/);
  await input.fill("10");
  assert.equal(await input.getAttribute("aria-invalid"), "false");
  await page.getByRole("link", { name: "分析", exact: true }).click();
  await page.waitForURL(/#\/analytics/);
  const params = new URLSearchParams(new URL(page.url()).hash.split("?")[1]);
  assert.equal(params.get("last"), "360");
  assert.equal(params.get("step"), "1h");
});

test("failed AI saves keep the draft available for retry", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/settings?chapter=ai");
  const ask = page.locator("[data-ai-row=ask]");
  const provider = ask.getByLabel("Ask Vega 接続先");
  const save = ask.getByRole("button", { name: /を保存$/ });
  await provider.selectOption("openai");
  await page.route("**/api/settings", (route) => route.fulfill({ status: 503, json: {} }), { times: 1 });
  await save.click();
  await ask.getByText(/保存できませんでした/).waitFor();
  assert.equal(await provider.inputValue(), "openai");
  await save.click();
  await ask.getByText("保存しました").waitFor();
  assert.equal(f.writes.at(-1).askProvider, "openai");
});

test("Ask Vega off copy says local rules are used and the model is cleared on save", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/settings?chapter=ai");
  const ask = page.locator("[data-ai-row=ask]");
  await ask.getByLabel("Ask Vega 接続先").selectOption("ollama");
  await ask.getByLabel("Ask Vega モデル").selectOption("llama3.2");
  await ask.getByRole("button", { name: /を保存$/ }).click();
  await ask.getByText("保存しました").waitFor();
  await ask.getByLabel("Ask Vega 接続先").selectOption("off");
  const note = ask.locator(".inactive-note");
  await note.waitFor();
  const copy = await note.innerText();
  assert.match(copy, /外部送信なしのローカルルール/);
  assert.match(copy, /保存するとモデル設定は消去/);
  assert.doesNotMatch(copy, /残したまま/);
  await ask.getByRole("button", { name: /を保存$/ }).click();
  await ask.getByText("保存しました").waitFor();
  assert.equal(f.writes.at(-1).askProvider, "off");
  assert.equal(f.writes.at(-1).askModel, "");
});

test("AI drafts survive chapter navigation without leaking keys or sibling routes", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/settings?chapter=ai", { hasTouch: true });
  const ask = page.locator("[data-ai-row=ask]");
  const provider = ask.getByLabel("Ask Vega 接続先");
  const scope = page.getByRole("combobox", { name: "タイトル翻訳の対象", exact: true });
  const save = ask.getByRole("button", { name: /を保存$/ });
  const missingKey = ask.getByText(/キーが未登録/);
  await provider.selectOption("ollama");
  await ask.getByText("端末内で処理").waitFor();
  assert.equal(await missingKey.count(), 0);
  await provider.selectOption("openai");
  await missingKey.waitFor();
  await scope.selectOption("list");
  await ask.getByLabel("Ask Vega モデル").selectOption("custom");
  const model = ask.getByLabel("Ask Vega モデル名");
  await model.fill("gpt-5.4-mini");
  const connect = ask.getByRole("link", { name: "接続でキーを登録" });
  const discard = ask.getByRole("button", { name: /の変更を破棄$/ });
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 664 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    for (const control of [connect, discard, save]) {
      const bounds = await control.boundingBox();
      assert.ok(bounds.height >= 48 && bounds.x >= 0 && bounds.x + bounds.width <= width);
    }
  }
  await connect.press("Enter");
  await page.waitForSelector("#chapter-title:focus");
  const key = page.getByLabel("OpenAI API の API キー");
  await key.fill("unsaved-test-key");
  await nav(page).getByRole("link", { name: "AI", exact: true }).tap();
  assert.equal(await model.inputValue(), "gpt-5.4-mini");
  assert.equal(await key.count(), 0);
  await connect.tap();
  assert.equal(await key.inputValue(), "");
  await nav(page).getByRole("link", { name: "データとプライバシー" }).tap();
  assert.ok((await page.locator(".send-list li").allInnerTexts()).every((line) => /送信しない/.test(line)));
  assert.equal(f.writes.length, 0);
  assert.doesNotMatch(JSON.stringify(await stored(page)), /unsaved-test-key|gpt-5\.4-mini/);
  await nav(page).getByRole("link", { name: "AI", exact: true }).tap();
  await save.press("Enter");
  await ask.getByText("保存しました").waitFor();
  assert.ok(await save.evaluate((el) => document.activeElement === el));
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].askProvider, "openai");
  assert.equal(f.writes[0].titleTranslation.mode, "off");
  assert.equal(await scope.inputValue(), "list");
  assert.doesNotMatch(JSON.stringify(f.writes), /unsaved-test-key/);
  await provider.selectOption("gemini");
  await discard.press("Enter");
  assert.equal(await provider.inputValue(), "openai");
  assert.ok(await provider.evaluate((el) => document.activeElement === el));
  await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("link", { name: "概要" }).click();
  await page.waitForURL(/#\/overview/);
  await page.getByRole("link", { name: "設定", exact: true }).click();
  await nav(page).getByRole("link", { name: "AI", exact: true }).click();
  assert.equal(await scope.inputValue(), "off");
  assert.equal(f.writes.length, 1);
});
