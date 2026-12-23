const test = require("node:test");
const assert = require("node:assert/strict");
const { startDashboard, open } = require("./browser-fixture.cjs");

const palette = (page) => page.getByRole("dialog", { name: "コマンド検索" });
const hash = (page) => new URL(page.url()).hash;

test("command palette opens from the shortcut, the button and slash, and navigates locally", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/overview");
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.getByRole("heading", { name: "現在" }).waitFor();
  await page.keyboard.press("Control+k");
  await palette(page).waitFor();
  await page.keyboard.press("Escape");
  await palette(page).waitFor({ state: "detached" });
  await page.keyboard.press("/");
  await palette(page).waitFor();
  await page.keyboard.press("Escape");
  await palette(page).waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Ask Vega" }).click();
  await page.getByRole("button", { name: "コマンド検索" }).click();
  const box = palette(page);
  await box.waitFor();
  const input = box.getByRole("combobox", { name: "コマンド検索" });
  assert.equal(await input.evaluate((el) => el === document.activeElement), true);
  assert.deepEqual(await box.getByRole("option").allInnerTexts(), ["概要", "分析", "タスク", "設定"]);

  await input.fill("分析");
  await input.press("Enter");
  await box.waitFor({ state: "detached" });
  assert.ok(hash(page).startsWith("#/analytics"));

  await page.keyboard.press("/");
  await input.fill("未完了");
  await box.getByRole("option", { name: /タスク · 未完了/ }).waitFor();
  await input.press("Enter");
  await page.waitForFunction(() => location.hash.startsWith("#/tasks") && location.hash.includes("view=open"));
  await page.getByLabel("検索", { exact: true }).focus();
  await page.keyboard.type("/");
  await palette(page).waitFor({ state: "detached" });
  assert.equal(await page.getByLabel("検索", { exact: true }).inputValue(), "/");
  await page.getByLabel("検索", { exact: true }).fill("");

  await page.keyboard.press("Control+k");
  await input.fill("AI");
  await box.getByRole("option", { name: "設定 · AI" }).click();
  await page.waitForFunction(() => location.hash.startsWith("#/settings") && location.hash.includes("chapter=ai"));
  assert.deepEqual(errors, []);
});

test("palette task matches open the right pane without changing the screen", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics");
  await page.getByRole("heading", { name: "フロー", exact: true }).waitFor();
  await page.keyboard.press("Control+k");
  const input = palette(page).getByRole("combobox");
  await input.fill("task-5");
  await palette(page).getByRole("option", { name: /task-5 ·/ }).waitFor();
  await page.keyboard.press("Enter");
  await palette(page).waitFor({ state: "detached" });
  const pane = page.getByRole("complementary", { name: "タスク詳細" });
  await pane.waitFor();
  assert.ok(hash(page).startsWith("#/analytics"));
  assert.equal(new URLSearchParams(hash(page).split("?")[1]).get("task"), "task-5");
  assert.equal(await page.locator("[role=dialog][aria-modal=true]").count(), 0);
  const docked = page.locator("aside.inspector");
  await page.keyboard.press("Control+k");
  await palette(page).waitFor();
  assert.equal(await docked.count(), 1, "palette and inspector are independent");
  await page.keyboard.press("Escape");
  await palette(page).waitFor({ state: "detached" });
  assert.equal(await docked.count(), 1, "closing the palette keeps the pane");
});

test("asking Vega shows a grounded answer with source links and an analytics action", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/overview");
  await page.getByRole("heading", { name: "現在" }).waitFor();
  await page.getByRole("button", { name: "Ask Vega" }).click();
  const box = page.getByRole("dialog", { name: "Ask Vega" });
  const input = box.getByRole("textbox", { name: "質問" });
  await input.fill("どこで滞留している？");
  const ask = box.getByRole("button", { name: "送信" });
  await ask.waitFor();
  const requests = [];
  page.on("request", (r) => r.url().includes("/api/ask") && requests.push(r));
  await ask.click();
  const answer = box.locator(".task-ask-answer");
  await answer.waitFor();
  assert.ok((await answer.innerText()).length > 10);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method(), "POST");
  assert.ok(new URL(requests[0].url()).searchParams.get("q"));
  const sources = box.locator(".task-ask-sources");
  const taskSource = sources.getByRole("button", { name: /^task-\d+/ }).first();
  await taskSource.waitFor();
  const id = (await taskSource.innerText()).trim();
  await taskSource.click();
  await box.waitFor({ state: "detached" });
  await page.getByRole("complementary", { name: "タスク詳細" }).waitFor();
  assert.equal(new URLSearchParams(hash(page).split("?")[1]).get("task"), id);
  assert.ok(hash(page).startsWith("#/overview"), "source links keep the current screen");

  await page.getByRole("button", { name: "Ask Vega" }).click();
  await page.route("**/api/ask?*", async (route) => {
    const { engine, turns } = route.request().postDataJSON();
    assert.equal(engine, "metrics");
    assert.equal(turns.length, 1);
    await route.fulfill({ json: { answer: "CI の集計結果", sources: ["#health"] } });
  });
  await box.getByRole("textbox", { name: "質問" }).fill("CI の状況は？");
  await box.getByRole("button", { name: "送信" }).click();
  await box.locator(".task-ask-answer").nth(1).waitFor();
  await box.getByRole("button", { name: "分析で開く" }).last().click();
  await page.waitForFunction(() => location.hash.startsWith("#/analytics"));
});

for (const engine of ["webkit", "chromium"]) {
  test(`Ask drafts locally, stops a pending turn, and retries independently in ${engine}`, async (t) => {
    const f = await startDashboard(t, { engine });
    const mobile = engine === "webkit";
    const page = await open(f, "#/overview", mobile ? { viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true } : {});
    let release;
    const delayed = new Promise((resolve) => { release = resolve; });
    const requests = [];
    await page.route("**/api/ask?*", async (route) => {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) await delayed;
      await route.fulfill({ json: { answer: "集計に基づく回答", sources: ["#health"] } });
    });
    await page.getByRole("button", { name: "Ask Vega" }).click();
    const chat = page.getByRole("dialog", { name: "Ask Vega" });
    const draft = chat.getByRole("textbox", { name: "質問" });
    await chat.getByRole("button", { name: "CI の状況は？" }).click();
    assert.equal(await draft.inputValue(), "CI の状況は？");
    assert.equal(requests.length, 0);
    await draft.evaluate((field) => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true })));
    assert.equal(requests.length, 0);
    await draft.press(mobile ? "Enter" : "Shift+Enter");
    assert.equal(await draft.inputValue(), "CI の状況は？\n");
    const sent = page.waitForRequest("**/api/ask?*");
    await chat.getByRole("button", { name: "送信" }).click();
    await sent;
    await chat.getByRole("heading", { name: "CI の状況は？" }).waitFor();
    await chat.getByRole("status").filter({ hasText: "集計中…" }).waitFor();
    await chat.getByRole("button", { name: "停止" }).click();
    assert.equal(await draft.inputValue(), "CI の状況は？\n");
    await chat.getByRole("button", { name: "再試行" }).click();
    await chat.getByText("集計に基づく回答").waitFor();
    assert.equal(await draft.getAttribute("placeholder"), "開発データに質問…");
    release();
    assert.deepEqual(requests, [{}, {}]);
  });
}

test("global chat carries completed turns on the chosen engine and clears them on switch", async (t) => {
  const f = await startDashboard(t, {
    engine: "webkit",
    ai: {
      settings: async () => ({
        askProvider: "openai", askModel: "fixture", askEffort: "low", keyStatus: { openai: true },
      }),
      prepareTaskAsk: async () => null,
      taskAskApple: true,
    },
  });
  const page = await open(f, "#/overview", { viewport: { width: 320, height: 568 }, hasTouch: true });
  const requests = [];
  let release;
  const delayed = new Promise((resolve) => { release = resolve; });
  await page.route("**/api/ask?*", async (route) => {
    const request = route.request();
    requests.push({ body: request.postDataJSON(), query: new URL(request.url()).searchParams, headers: request.headers() });
    if (request.postDataJSON().question === "取り消す質問") await delayed;
    await route.fulfill({
      contentType: "application/x-ndjson",
      body: [
        { type: "delta", text: "**回答** " },
        { type: "delta", text: "[危険](javascript:alert(1)) ![画像](https://invalid.test/image)" },
        { type: "done", sources: ["task:task-5"], prUnavailable: false },
      ].map((event) => JSON.stringify(event)).join("\n") + "\n",
    });
  });
  await page.getByRole("button", { name: "Ask Vega" }).click();
  const chat = page.getByRole("dialog", { name: "Ask Vega" });
  const input = chat.getByRole("textbox", { name: "質問" });
  const answer = "**回答** [危険](javascript:alert(1)) ![画像](https://invalid.test/image)";
  const long = "経緯を整理してください。".repeat(900);
  async function send(question, replies) {
    await input.fill(question);
    const saved = page.waitForResponse((reply) => reply.url().endsWith("/api/v2/conversations") && reply.request().method() === "POST");
    await chat.getByRole("button", { name: "送信" }).click();
    assert.ok((await saved).ok());
    await chat.locator("strong").nth(replies - 1).waitFor();
  }
  await send(long, 1);
  await send("根拠は？", 2);
  assert.deepEqual(requests.map(({ body }) => body), [
    { question: long, engine: "apple", includeReference: true, turns: [] },
    { question: "根拠は？", engine: "apple", includeReference: true, turns: [{ question: long, answer }] },
  ]);
  for (const { query, headers } of requests) {
    assert.deepEqual([...query.keys()], ["from", "to"]);
    assert.equal(headers.accept, "application/x-ndjson");
  }
  assert.equal(await chat.locator("img, a[href^='javascript:']").count(), 0);
  assert.equal(await chat.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  await chat.getByText("送信設定", { exact: true }).click();
  await chat.getByRole("combobox", { name: "使用するモデル" }).selectOption("configured");
  await chat.getByText(/OpenAI API に送信/).waitFor();
  await chat.getByRole("checkbox", { name: "開発データを含める" }).uncheck();
  await chat.getByRole("button", { name: "設定を閉じる" }).click();
  await send("別の質問", 1);
  assert.deepEqual(requests[2].body, {
    question: "別の質問", engine: "configured", includeReference: false, turns: [],
    route: { provider: "openai", model: "fixture", effort: "low" },
  });
  await input.fill("取り消す質問");
  const sent = page.waitForRequest("**/api/ask?*");
  await chat.getByRole("button", { name: "送信" }).click();
  await sent;
  await chat.getByRole("button", { name: "新しい会話" }).click();
  assert.equal(await chat.locator(".chat-turn").count(), 0);
  release();
  await send("やり直す", 1);
  assert.deepEqual(requests[4].body.turns, []);
  assert.equal(await chat.locator(".chat-turn").count(), 1);
  await chat.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "Ask Vega" }).click();
  const picker = chat.getByRole("combobox", { name: "使用するモデル" });
  assert.equal(await picker.inputValue(), "configured");
  await page.reload();
  await page.getByRole("button", { name: "Ask Vega" }).click();
  await picker.locator("option[value=configured]").waitFor({ state: "attached" });
  assert.equal(await picker.inputValue(), "configured");
  for (let i = 0; i < 9; i++) await send("過去2年の例 " + i, i + 1);
  assert.deepEqual(requests.at(-1).body.turns,
    Array.from({ length: 8 }, (_, i) => ({ question: "過去2年の例 " + i, answer })));
});

test("Ask Vega keeps its title and model controls visible at phone widths", async (t) => {
  const f = await startDashboard(t, {
    engine: "webkit",
    ai: {
      settings: async () => ({ askProvider: "gemini", askModel: "gemini-2.5-flash", keyStatus: { gemini: true } }),
      taskAskApple: true,
    },
  });
  for (const width of [320, 390, 430]) {
    const page = await open(f, "#/overview", { viewport: { width, height: 664 }, hasTouch: true, isMobile: true });
    await page.getByRole("button", { name: "Ask Vega" }).click();
    const chat = page.getByRole("dialog", { name: "Ask Vega" });
    const picker = chat.getByRole("combobox", { name: "使用するモデル" });
    await picker.selectOption("configured");
    assert.match(await picker.locator("option:checked").textContent(), /Gemini.*gemini-2.5-flash/);
    assert.equal(await chat.getByRole("textbox", { name: "質問" }).getAttribute("placeholder"), "Vega に質問…");
    assert.ok((await chat.locator(".chat-header").boundingBox()).height <= 60);
    for (const control of [picker, ...await chat.locator(".chat-header button").all()]) {
      const { x, y, width: controlWidth, height } = await control.boundingBox();
      assert.ok(x >= 0 && y >= 0 && x + controlWidth <= width && y + height <= 664);
      assert.ok(height >= 48 && controlWidth >= 48);
    }
    assert.ok((await picker.boundingBox()).width >= 230);
    await page.close();
  }
});

test("shared conversation history resumes on a phone, stays scoped, and saves only completed turns", async (t) => {
  const { randomUUID } = require("node:crypto");
  const f = await startDashboard(t, { engine: "webkit", ai: {
    settings: async () => ({ askProvider: "openai", askModel: "fixture", askEffort: "low", keyStatus: { openai: true } }),
    taskAskApple: true,
    prepareTaskAsk: async () => null,
  } });
  const records = new Map();
  const saves = [];
  const asks = [];
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  async function stub(page) {
    await page.route("**/api/v2/conversations**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const taskId = url.searchParams.get("taskId");
      const summary = ({ turns, ...item }) => item;
      if (request.method() === "POST") {
        const body = request.postDataJSON();
        saves.push(body);
        assert.deepEqual(Object.keys(body).sort(), ["engine", "id", "taskId", "turn", "version"]);
        assert.deepEqual(Object.keys(body.turn).sort(), ["answer", "question", "sources"]);
        const record = body.id === null ? {
          id: randomUUID(), taskId: body.taskId, engine: body.engine, title: body.turn.question,
          version: 0, turns: [],
        } : records.get(body.id);
        if (!record || record.taskId !== body.taskId) return route.fulfill({ status: 404 });
        if (record.version !== body.version || record.engine !== body.engine) return route.fulfill({ status: 409 });
        record.version++;
        record.updatedAt = new Date().toISOString();
        record.turns.push(body.turn);
        records.set(record.id, record);
        return route.fulfill({ status: body.id === null ? 201 : 200, json: summary(record) });
      }
      if (url.pathname === "/api/v2/conversations") {
        return route.fulfill({ json: { items: [...records.values()].filter((item) => item.taskId === taskId).map(summary) } });
      }
      const record = records.get(url.pathname.split("/").at(-1));
      if (!record || record.taskId !== taskId) return route.fulfill({ status: 404 });
      if (request.method() === "DELETE") {
        if (record.version !== Number(url.searchParams.get("version"))) return route.fulfill({ status: 409 });
        records.delete(record.id);
        return route.fulfill({ json: { deleted: true } });
      }
      return route.fulfill({ json: record });
    });
    await page.route(/\/api\/(task-)?ask\?/, async (route) => {
      const body = route.request().postDataJSON();
      asks.push(body);
      if (body.question === "取り消す") await pending;
      await route.fulfill({ json: { answer: "**回答** " + body.question, sources: [] } });
    });
  }

  async function send(page, question, task = false) {
    await page.getByRole("textbox", { name: "質問" }).fill(question);
    const response = page.waitForResponse((reply) => reply.url().includes("/api/v2/conversations") && reply.request().method() === "POST");
    await page.getByRole("button", { name: "送信", exact: true }).click();
    assert.ok((await response).ok());
    await page.getByRole("log", { name: task ? "このタスクの会話" : "ダッシュボードの会話" }).getByText("回答 " + question).waitFor();
  }

  const desktop = await open(f, "#/overview");
  await stub(desktop);
  const ask = (page) => page.getByRole("button", { name: "Ask Vega" }).click();
  const history = (page) => page.getByRole("button", { name: "履歴", exact: true }).click();
  await ask(desktop);
  await desktop.getByRole("combobox", { name: "使用するモデル" }).selectOption("configured");
  await send(desktop, "デスクトップの質問");
  assert.equal(saves[0].engine, "configured:openai:fixture:low");

  const phone = await open(f, "#/overview", { viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true });
  await stub(phone);
  await ask(phone);
  await history(phone);
  await phone.getByRole("button", { name: /デスクトップの質問.*openai.*fixture/ }).click();
  await phone.getByText("回答 デスクトップの質問").waitFor();
  const input = phone.getByRole("textbox", { name: "質問" });
  await input.fill("続き");
  assert.ok(await phone.getByRole("button", { name: "送信", exact: true }).isDisabled());
  await phone.getByRole("button", { name: "元のモデルを使う" }).click();
  await send(phone, "続き");
  assert.deepEqual(asks.at(-1).turns, [{ question: "デスクトップの質問", answer: "**回答** デスクトップの質問" }]);
  assert.equal(saves[1].id, [...records.keys()][0]);
  assert.equal(saves[1].version, 1);
  await input.fill("取り消す");
  const sent = phone.waitForRequest("**/api/ask?*");
  await phone.getByRole("button", { name: "送信", exact: true }).click();
  await sent;
  await phone.getByRole("button", { name: "新しい会話" }).click();
  release();
  await phone.reload();
  await ask(phone);
  assert.equal(await phone.locator(".chat-turn").count(), 0);
  await history(phone);
  await phone.getByRole("button", { name: /デスクトップの質問.*fixture/ }).click();
  await phone.getByText("回答 続き").waitFor();
  await history(phone);
  await phone.getByRole("button", { name: "戻る", exact: true }).click();
  await phone.getByText("回答 続き").waitFor();
  await history(phone);
  await phone.getByRole("button", { name: "デスクトップの質問を削除" }).click();
  await phone.getByRole("button", { name: "削除する", exact: true }).click();
  await phone.getByText("保存された会話はありません。").waitFor();
  await phone.getByRole("button", { name: "戻る", exact: true }).click();
  assert.equal(await phone.locator(".chat-turn").count(), 0);

  await phone.getByRole("button", { name: "閉じる", exact: true }).click();
  await phone.goto(f.base + "?refresh=0#/tasks?task=task-2&pane=ask");
  await send(phone, "タスク専用", true);
  assert.equal(saves[2].taskId, "task-2");
  await phone.goto(f.base + "?refresh=0#/tasks?task=task-4&pane=ask");
  await history(phone);
  await phone.getByText("保存された会話はありません。").waitFor();
  await phone.goto(f.base + "?refresh=0#/tasks?task=task-2&pane=ask");
  await history(phone);
  await phone.getByRole("button", { name: /タスク専用.*Apple Intelligence/ }).click();
  await phone.getByText("回答 タスク専用").waitFor();
  assert.equal(saves.length, 3);
});

test("an Ask Vega turn drafts a proposal that a human approves, and notifications opt in", async (t) => {
  const f = await startDashboard(t);
  const at = new Date(f.now - 30 * 3_600_000).toISOString();
  for (let n = 200; n < 240; n++) f.items.push({ ...f.items[0], id: "task-" + n, createdAt: at, updatedAt: at, history: [], landing: { prNumber: n, mergedAt: at } });
  const page = await open(f, "#/overview");
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.evaluate(() => Object.defineProperty(crypto, "randomUUID", { value: undefined }));
  await page.getByRole("button", { name: "Ask Vega" }).click();
  const chat = page.getByRole("dialog", { name: "Ask Vega" });
  await chat.getByRole("textbox", { name: "質問" }).fill("CI の状況は？");
  await chat.getByRole("button", { name: "送信" }).click();
  await chat.getByText("svega pr list-holds --json").waitFor();
  await chat.getByRole("button", { name: "この回答から変更提案を下書き" }).click();
  assert.ok(await chat.getByRole("textbox", { name: "仮説" }).inputValue());
  await chat.getByRole("textbox", { name: "受け入れ条件（必須）" }).fill("CI が通る");
  const saved = page.waitForRequest((r) => r.url().endsWith("/api/v2/proposals") && r.method() === "POST");
  await chat.getByRole("button", { name: "下書きを保存" }).click();
  assert.ok((await saved).postDataJSON().citations.some((citation) => citation.startsWith("pr:")));
  await chat.getByText("承認待ち（未実行）").waitFor();
  assert.equal(await chat.getByText("svega task add").count(), 0);
  await chat.getByRole("button", { name: "承認", exact: true }).click();
  await chat.locator("code", { hasText: "svega task add" }).waitFor();
  await chat.getByRole("textbox", { name: "実行タスク ID" }).fill("task-1");
  await chat.getByRole("button", { name: "タスクを紐付け" }).click();
  await chat.getByText(/ロールアウト比較: (未測定|観察中|再発)/).waitFor();
  await chat.getByRole("button", { name: "CI と SLO" }).click();
  await chat.waitFor({ state: "detached" });
  assert.ok(hash(page).startsWith("#/analytics?section=ci"));
  await page.goto(page.url().split("#")[0] + "#/settings?chapter=metrics");
  await page.getByRole("radio", { name: "オン", exact: true }).click();
  await page.locator(".chapter .banner").first().waitFor();
  assert.deepEqual(errors, []);
});
