const test = require("node:test");
const assert = require("node:assert/strict");
const { startDashboard, open } = require("./browser-fixture.cjs");

function watch(page) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}
const hash = (page) => new URL(page.url()).hash;

test("shell has compact distinct navigation and one context bar on every screen except settings", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/overview");
  const errors = watch(page);
  const bar = page.locator("header.top-bar");
  await bar.waitFor();
  assert.equal(Math.round((await bar.boundingBox()).height), 56);
  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  const tabs = nav.getByRole("link");
  assert.deepEqual(await tabs.allInnerTexts(), ["概要", "分析", "タスク"]);
  assert.deepEqual(await tabs.evaluateAll((links) => links.map((a) => a.getAttribute("href"))), ["#/overview", "#/analytics", "#/tasks"]);
  const selected = await tabs.first().evaluate((a) => {
    const own = getComputedStyle(a);
    const underline = getComputedStyle(a, "::after");
    return { radius: own.borderRadius, background: own.backgroundColor, height: underline.height, opacity: underline.opacity, color: underline.backgroundColor };
  });
  assert.equal(selected.radius, "0px");
  assert.equal(selected.background, "rgba(0, 0, 0, 0)");
  assert.equal(selected.height, "2px");
  assert.equal(selected.opacity, "1");
  assert.notEqual(selected.color, "rgba(0, 0, 0, 0)");
  const context = page.getByRole("toolbar", { name: "表示条件" });
  const height = (await context.boundingBox()).height;
  assert.ok(height >= 44 && height < 60, "context bar height " + height);
  assert.equal(await page.locator("button.theme, button.language").count(), 0, "old header theme cycle and language buttons are gone");
  const steps = await page.getByLabel("粒度").locator("option").allInnerTexts();
  assert.deepEqual(steps, ["自動", "1分", "5分", "15分", "30分", "1時間", "3時間", "6時間", "12時間", "1日", "1週"]);
  assert.deepEqual(await page.getByLabel("比較", { exact: true }).locator("option").allInnerTexts(), ["なし", "前期間", "1週間前"]);
  assert.equal(await context.evaluate((el) => getComputedStyle(el).position), "sticky");

  await nav.getByRole("link", { name: "タスク" }).click();
  await page.waitForFunction(() => location.hash.startsWith("#/tasks"));
  assert.equal(await page.getByRole("toolbar", { name: "表示条件" }).count(), 1);
  assert.equal(await page.getByLabel("粒度").count(), 0, "tasks has no chart granularity control");
  assert.equal(await page.getByLabel("比較", { exact: true }).count(), 0, "tasks has no chart comparison control");
  await page.getByRole("link", { name: "設定" }).click();
  await page.waitForFunction(() => location.hash.startsWith("#/settings"));
  assert.equal(await page.getByRole("toolbar", { name: "表示条件" }).count(), 0);
  assert.equal(await page.getByRole("group", { name: "集計期間" }).count(), 0, "settings has no time controls");
  assert.equal(await page.getByRole("button", { name: "今すぐ更新" }).count(), 0);
  await nav.getByRole("link", { name: "分析" }).click();
  await page.waitForFunction(() => location.hash.startsWith("#/analytics"));
  assert.equal(await page.getByRole("toolbar", { name: "表示条件" }).count(), 1);
  assert.deepEqual(errors, []);
});

test("legacy links redirect to the new URLs and Back navigates between screens", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#overview");
  watch(page);
  await page.waitForFunction(() => location.hash.startsWith("#/overview"));
  const expectations = [
    ["#active", "#/tasks?view=open"],
    ["#active/stale", "#/tasks?view=stale"],
    ["#health", "#/analytics?section=ci"],
    ["#quality", "#/analytics?section=quality"],
    ["#quality/failed", "#/tasks?passed=false&target=attempts"],
    ["#tasks", "#/tasks"],
    ["#tasks/failure", "#/tasks?view=ciFail"],
    ["#tasks/all?q=Missing", "#/tasks?q=Missing"],
  ];
  for (const [from, to] of expectations) {
    await page.goto(f.base + "?refresh=0" + from);
    await page.reload();
    const got = hash(page);
    const sorted = (value) => { const [p, q = ""] = value.split("?"); return p + "?" + [...new URLSearchParams(q)].sort().join("&"); };
    assert.equal(sorted(got).replace(/\?$/, ""), sorted(to).replace(/\?$/, ""), from + " -> " + got);
  }
  await page.goto(f.base + "?refresh=0#/overview");
  await page.getByRole("heading", { name: "現在" }).waitFor();
  for (const [from, to] of [["#active/stale", "#/tasks?view=stale"], ["#quality/failed", "#/tasks?target=attempts&passed=false"], ["#health", "#/analytics?section=ci"]]) {
    await page.evaluate((value) => { location.hash = value; }, from);
    await page.waitForFunction((value) => location.hash === value, to);
  }
  await page.goto(f.base + "?refresh=0&trend=statuses#overview");
  await page.waitForFunction(() => location.hash.startsWith("#/analytics"));
  assert.equal(new URL(page.url()).search, "", "legacy query parameters are removed from the address");
  await page.goto(f.base + "?refresh=0&minutes=60#overview");
  await page.waitForFunction(() => location.hash.includes("last=60"));

  await page.goto(f.base + "?refresh=0#/overview");
  await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("link", { name: "分析" }).click();
  await page.waitForFunction(() => location.hash.startsWith("#/analytics"));
  await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("link", { name: "タスク" }).click();
  await page.waitForFunction(() => location.hash.startsWith("#/tasks"));
  await page.goBack();
  await page.waitForFunction(() => location.hash.startsWith("#/analytics"));
  assert.equal(await page.getByRole("heading", { name: "フロー", exact: true }).count(), 1);
  await page.goBack();
  await page.waitForFunction(() => location.hash.startsWith("#/overview"));
  await page.getByRole("heading", { name: "現在" }).waitFor();
});

test("overview leads with attention and uses one connected current-state panel", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/overview");
  const errors = watch(page);
  const attention = page.getByRole("region", { name: "要確認" });
  const live = page.getByRole("region", { name: "現在" });
  await live.waitFor();
  assert.equal(await live.getByText("LIVE", { exact: true }).count(), 0);
  assert.equal(await page.evaluate(() => {
    const attentionEl = document.querySelector(".attention-strip");
    const liveEl = document.querySelector(".live-band");
    return Boolean(attentionEl.compareDocumentPosition(liveEl) & Node.DOCUMENT_POSITION_FOLLOWING);
  }), true, "attention precedes the current-state section");

  const items = attention.locator(".attention-item");
  assert.equal(await items.count(), 2);
  assert.match(await attention.locator("[data-attention=stale]").innerText(), /24時間以上の滞留[\s\S]*1/);
  assert.match(await attention.locator("[data-attention=budget]").innerText(), /CI のエラーバジェットを超過しています[\s\S]*直近7日で失敗 4 件/);
  assert.equal(await attention.locator("[data-attention=rework]").count(), 0);

  const stages = live.getByRole("list", { name: "工程別の件数" }).getByRole("listitem");
  assert.equal(await stages.count(), 5);
  const names = await live.locator(".funnel-name").allInnerTexts();
  assert.deepEqual(names.map((n) => n.trim()), ["起票済み", "ベース確認済み", "着手中", "レビュー待ち", "マージ待ち"]);
  await live.locator(".run-indicator").getByText("稼働中 1").waitFor();
  assert.match(await stages.nth(2).innerText(), /最長 8 時間/);
  assert.doesNotMatch(await live.locator(".funnel").innerText(), /%/);
  assert.equal(await live.locator(".funnel-bar").count(), 0);
  const geometry = await page.evaluate(() => {
    const panel = document.querySelector(".pipeline-panel").getBoundingClientRect();
    const funnel = document.querySelector(".funnel").getBoundingClientRect();
    const aging = document.querySelector(".aging-inline").getBoundingClientRect();
    return { below: aging.top - funnel.bottom, slack: panel.bottom - aging.bottom };
  });
  assert.ok(geometry.below >= 8, "age distribution is below the stage counts");
  assert.ok(geometry.slack <= 20, "pipeline panel has no large empty tail: " + geometry.slack);
  assert.equal(await live.locator(".aging-panel .aging").count(), 0, "age distribution is not duplicated in the side panel");
  assert.equal(await live.getByRole("img", { name: /仕掛かりの経過時間/ }).locator(".seg").count(), 4);

  const firstStale = (await live.locator(".top-stale a").first().innerText()).split("\n").map((line) => line.trim()).filter(Boolean);
  assert.match(firstStale[0], /^Open work task-103/);
  assert.match(firstStale[1], /チェック通過 · 1\.3 日/);
  assert.equal(firstStale[2], "task-103");

  const period = page.getByRole("region", { name: "直近24時間" });
  await period.waitFor();
  assert.equal(await page.getByText("選択期間", { exact: true }).count(), 0);
  const cards = period.locator(".kpi");
  assert.equal(await cards.count(), 4);
  const text = await period.innerText();
  assert.match(text, /スループット[\s\S]*24 件/);
  assert.match(text, /1日換算 24 件 · 目標 100 件\/日/);
  assert.match(text, /4 \/ 24 件が失敗/);
  assert.match(text, /P95 [\d.]+ 時間 · 24 件/);
  assert.match(text, /20 \/ 24 件が初回合格 · 不合格 4 件/);
  assert.doesNotMatch(text, /エラーバジェット/, "the error budget is not repeated in the CI KPI");
  assert.equal(((await page.locator("main").innerText()).match(/エラーバジェット/g) ?? []).length, 1, "the error budget is stated once, in the attention strip");
  assert.equal((text.match(/P50/g) ?? []).length, 1, "P50 is stated once in the cycle KPI");
  const boxes = await cards.evaluateAll((els) => els.map((el) => { const b = el.getBoundingClientRect(); return { x: b.x, width: b.width }; }));
  assert.ok(Math.abs(boxes[0].x + boxes[0].width - boxes[1].x) < 2, "KPIs form one grouped row");
  assert.equal(await page.locator(".footnote").count(), 0);

  await cards.nth(1).click();
  await page.waitForFunction(() => location.hash.startsWith("#/tasks") && location.hash.includes("view=ciFail"));
  await page.waitForFunction(() => document.querySelectorAll("table[aria-label='タスク一覧'] tbody tr").length === 4);
  await page.goBack();
  await page.getByRole("region", { name: "直近24時間" }).waitFor();
  await page.locator(".funnel-stage").nth(3).getByRole("link").click();
  await page.waitForFunction(() => location.hash.includes("view=checks-passed"));
  await page.waitForFunction(() => document.querySelectorAll("table[aria-label='タスク一覧'] tbody tr").length === 1);
  assert.deepEqual(errors, []);
});

test("tasks keeps the active period, refresh and data status in one context bar", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/tasks?last=180");
  const errors = watch(page);
  const context = page.getByRole("toolbar", { name: "表示条件" });
  const period = context.getByRole("group", { name: "集計期間" });
  await period.getByRole("button", { name: "直近3時間" }).waitFor();
  await context.getByRole("button", { name: /^データの状態: 最新/ }).waitFor();
  const single = async () => ({
    toolbar: await context.count(),
    period: await page.getByRole("group", { name: "集計期間" }).count(),
    trigger: await page.locator(".time-trigger").count(),
    refresh: await page.getByRole("button", { name: "今すぐ更新" }).count(),
    interval: await page.getByLabel("自動更新の間隔").count(),
    status: await page.getByRole("button", { name: /^データの状態/ }).count(),
  });
  const once = { toolbar: 1, period: 1, trigger: 1, refresh: 1, interval: 1, status: 1 };
  assert.deepEqual(await single(), once);

  const forced = page.waitForRequest((request) => request.url().includes("/api/overview") && request.url().includes("minutes=180") && request.url().includes("force=1"));
  await context.getByRole("button", { name: "今すぐ更新" }).click();
  await forced;

  await period.getByRole("button", { name: "前の期間" }).click();
  await page.waitForFunction(() => location.hash.startsWith("#/tasks") && location.hash.includes("from=") && !location.hash.includes("last="));
  assert.equal(await period.getByRole("button", { name: "直近3時間" }).count(), 0, "the shifted period replaces the rolling label");

  await page.goto(f.base + "?refresh=0#/overview");
  await page.locator("[data-attention=budget]").click();
  await page.waitForFunction(() => location.hash.startsWith("#/tasks") && location.hash.includes("view=ciFail") && location.hash.includes("last=10080"));
  await period.getByRole("button", { name: "直近7日" }).waitFor();
  assert.deepEqual(await single(), once);
  assert.deepEqual(errors, []);
});

test("display menu holds the theme, language and density choices that used to be loose header buttons", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/tasks");
  watch(page);
  await page.getByRole("button", { name: "表示", exact: true }).click();
  const menu = page.getByRole("dialog", { name: "表示の設定" });
  await menu.getByRole("radio", { name: "ダーク" }).click();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
  await menu.getByRole("radio", { name: "コンパクト" }).click();
  assert.equal(await page.locator("html").getAttribute("data-density"), "compact");
  const title = page.locator(".task-name[data-task-id='task-4']");
  await title.waitFor();
  assert.match(await title.innerText(), /ウィジェット改善 4/);
  await menu.getByRole("radio", { name: "原文" }).click();
  await page.waitForFunction(() => document.querySelector(".task-name[data-task-id='task-4']")?.innerText.includes("Improve widget 4"));
  await menu.getByRole("radio", { name: "日本語" }).click();
  await page.waitForFunction(() => document.querySelector(".task-name[data-task-id='task-4']")?.innerText.includes("ウィジェット改善 4"));
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  await page.reload();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
  assert.equal(await page.locator("html").getAttribute("data-density"), "compact");
});

test("settings keep AI state, notes, feedback, keys and privacy visible", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/settings?chapter=ai");
  const bodyRows = [page.locator("[data-ai-row=body-summary]"), page.locator("[data-ai-row=body-translation]")];
  for (const row of bodyRows) {
    await row.waitFor();
    assert.equal(await row.locator(".ai-row-head .badge").first().isVisible(), true);
    assert.equal(await row.locator(".inactive-note").first().isVisible(), true);
    assert.equal(await row.locator(".row-actions").isVisible(), true);
  }
  const summary = bodyRows[0].getByLabel("やさしい要約");
  if (await summary.count()) {
    await summary.selectOption("manual");
    await bodyRows[0].getByText("未保存").waitFor();
  }

  await page.goto(f.base + "?refresh=0#/settings?chapter=connections");
  await page.locator("[data-ai-row=key-openai]").getByText("未設定").waitFor();
  await page.getByText("サーバーのメモリだけに保持").waitFor();
  await page.goto(f.base + "?refresh=0#/settings?chapter=privacy");
  await page.getByText("キャッシュと設定は Vega のキャッシュ領域にのみ保存されます。").waitFor();
});

test("narrow viewports keep the shell inside the screen", async (t) => {
  const f = await startDashboard(t);
  for (const width of [320, 390]) {
    for (const screen of ["overview", "analytics", "tasks", "settings"]) {
      const page = await open(f, "#/" + screen, { viewport: { width, height: 844 } });
      await page.waitForTimeout(1200);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, screen + " overflows at " + width);
      await page.close();
    }
  }
});

test("live refresh persists and polls when the event stream cannot connect", async (t) => {
  const f = await startDashboard(t);
  for (const width of [320, 390]) {
    const page = await f.browser.newPage({ viewport: { width, height: 844 }, hasTouch: true, isMobile: true });
    page.setDefaultTimeout(5000);
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    await page.route("**/api/v2/stream", (route) => route.abort());
    const events = [];
    const reads = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname === "/api/v2/stream") events.push(url);
      if (url.pathname === "/api/v2/series") reads.push(url);
    });
    await page.goto(f.base + "?refresh=0#/overview");
    const choice = page.getByLabel("自動更新の間隔");
    assert.equal(await choice.inputValue(), "0");
    assert.equal(events.length, 0);
    await choice.focus();
    assert.equal(await choice.evaluate((el) => el === document.activeElement), true);
    const box = await choice.boundingBox();
    assert.ok(box.height >= 48 && box.x >= 0 && box.x + box.width <= width);
    await Promise.all([
      page.waitForRequest("**/api/v2/stream"),
      choice.selectOption({ label: "ライブ" }),
    ]);
    await page.clock.fastForward(500);
    await Promise.all([page.waitForRequest("**/api/v2/stream"), page.reload()]);
    assert.equal(await choice.inputValue(), "live");
    await page.clock.fastForward(500);
    const fallback = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/v2/series");
    await page.clock.fastForward(60_000);
    await page.clock.fastForward(500);
    await fallback;
    assert.ok(reads.length > 1);
    assert.ok(reads.every((url) => !url.searchParams.has("force") && url.searchParams.get("refresh") === "60"));
    await page.close();
  }
});

test("live invalidations coalesce while visible and the stream closes when hidden or off", async (t) => {
  const f = await startDashboard(t);
  const page = await f.browser.newPage();
  page.setDefaultTimeout(5000);
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await page.addInitScript(() => {
    window.streams = [];
    window.hiddenForTest = false;
    Object.defineProperty(document, "hidden", { get: () => window.hiddenForTest });
    window.EventSource = class extends EventTarget {
      constructor(url) {
        super();
        this.url = url;
        this.closed = false;
        window.streams.push(this);
      }
      close() { this.closed = true; }
    };
  });
  const reads = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/v2/series") reads.push(url);
  });
  await page.goto(f.base + "?refresh=live#/overview");
  const choice = page.getByLabel("自動更新の間隔");
  await choice.waitFor();
  assert.deepEqual(await page.evaluate(() => window.streams.map(({ url, closed }) => [url, closed])), [["/api/v2/stream", false]]);
  const series = () => page.waitForRequest((request) => new URL(request.url()).pathname === "/api/v2/series");
  let requested = series();
  await page.clock.fastForward(500);
  await requested;
  const before = reads.length;
  await page.evaluate(() => {
    for (let i = 0; i < 3; i++) window.streams[0].dispatchEvent(new Event("invalidate"));
  });
  requested = series();
  await page.clock.fastForward(500);
  await requested;
  assert.equal(reads.length, before + 1);
  assert.equal(reads.at(-1).searchParams.has("force"), false);
  const setHidden = (hidden) => page.evaluate((value) => {
    window.hiddenForTest = value;
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await setHidden(true);
  assert.deepEqual(await page.evaluate(() => window.streams.map(({ closed }) => closed)), [true]);
  await page.clock.fastForward(61_000);
  assert.equal(reads.length, before + 1);
  await setHidden(false);
  assert.deepEqual(await page.evaluate(() => window.streams.map(({ closed }) => closed)), [true, false]);
  await choice.selectOption("0");
  assert.deepEqual(await page.evaluate(() => window.streams.map(({ closed }) => closed)), [true, true]);
  await page.clock.fastForward(61_000);
  assert.equal(reads.length, before + 1);
});

const inspectorUrl = "#/tasks?task=task-2&pane=content";
const receivesPointer = (locator) => locator.evaluate((el) => {
  const { x, y, width, height } = el.getBoundingClientRect();
  return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
});

test("docked inspector stays below both chrome popovers", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, inspectorUrl, { viewport: { width: 1440, height: 900 } });
  await page.locator(".inspector").waitFor();

  const status = page.getByRole("button", { name: /^データの状態/ });
  const data = page.getByRole("dialog", { name: "データの状態" });
  await status.click();
  assert.equal(await receivesPointer(data), true, "data status receives the pointer");
  await data.click();
  assert.ok(await data.isVisible());

  const display = page.getByRole("button", { name: "表示", exact: true });
  await display.click();
  const menu = page.getByRole("dialog", { name: "表示の設定" });
  const compact = menu.getByRole("radio", { name: "コンパクト" });
  assert.equal(await receivesPointer(compact), true, "compact option receives the pointer");
  await compact.click();
  assert.equal(await compact.getAttribute("aria-checked"), "true");
  const settings = menu.getByRole("link", { name: "すべての設定を開く" });
  assert.equal(await receivesPointer(settings), true, "settings link receives the pointer");
  await settings.click();
  await page.waitForFunction(() => location.hash.startsWith("#/settings"));
});

test("Escape dismisses each chrome popover before the docked inspector", async (t) => {
  const f = await startDashboard(t);
  for (const [name, label] of [["表示", "表示の設定"], [/^データの状態/, "データの状態"]]) {
    const page = await open(f, inspectorUrl, { viewport: { width: 1440, height: 900 } });
    const inspector = page.locator(".inspector");
    await inspector.waitFor();
    const trigger = page.getByRole("button", { name, exact: true });
    const panel = page.getByRole("dialog", { name: label });
    await trigger.click();
    await panel.waitFor();
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });
    assert.ok(await inspector.isVisible(), label + " closes before the inspector");
    assert.equal(await trigger.evaluate((el) => el === document.activeElement), true);
    await page.keyboard.press("Escape");
    await inspector.waitFor({ state: "detached" });
    await page.close();
  }
});

test("modal inspector and scrim cover the chrome just below the docked breakpoint", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, inspectorUrl, { viewport: { width: 1199, height: 900 } });
  const inspector = page.locator(".inspector-dialog[aria-modal=true]");
  await inspector.waitFor();
  assert.deepEqual(await page.evaluate(() => ({
    pane: Boolean(document.elementFromPoint(innerWidth - 10, 25)?.closest(".inspector")),
    scrim: document.elementFromPoint(10, 25)?.matches(".inspector-scrim"),
  })), { pane: true, scrim: true });
  await page.keyboard.press("Escape");
  await inspector.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "表示", exact: true }).click();
  await page.getByRole("dialog", { name: "表示の設定" }).waitFor();
});
