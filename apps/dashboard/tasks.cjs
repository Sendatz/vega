const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { webkit } = require("playwright-core");
const { startDashboard, open } = require("./browser-fixture.cjs");

const rows = (page) => page.locator("table[aria-label='タスク一覧'] tbody tr");
const rowCount = (page, n) => page.waitForFunction((count) => document.querySelectorAll("table[aria-label='タスク一覧'] tbody tr").length === count, n);
const hashParams = (page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1]);
const normalizedInnerTexts = async (locator) => (await locator.allInnerTexts()).map((text) => text.trim().replace(/\s+/g, " "));
const titleAi = (mode, generate, translation = "off") => {
  const route = { provider: "hidden-provider", model: "hidden-model", effort: "default" };
  const config = {
    provider: "apple", model: "apple-intelligence", summary: "off", translation, hasKey: false,
    askProvider: "off", askModel: "", effort: "default", askEffort: "default",
    titleTranslation: { mode, list: route, detail: route },
    keyStatus: { openai: false, claude: false, gemini: false },
  };
  return { settings: async () => config, save: async () => config, generate };
};

test("task list: saved views, facets, search, cohort summary, excerpts and exports", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/tasks");
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await rowCount(page, 30);
  const views = page.getByRole("group", { name: "タスクの状態" });
  assert.deepEqual(await normalizedInnerTexts(views.getByRole("button")), ["すべて 30", "未完了 5", "マージ済み 24", "停止 1"]);
  const filterButton = page.getByRole("button", { name: /^フィルター/ });
  await filterButton.click();
  const facets = page.getByRole("dialog", { name: "絞り込み" });
  for (const name of ["状態", "CI", "モデル", "種類", "担当", "原因"])
    assert.equal(await facets.getByRole("group", { name, exact: true }).count(), 1, name);
  await page.keyboard.press("Escape");
  const cohort = page.locator(".cohort-bar");
  assert.match(await cohort.innerText(), /^30 件[\s\S]*リンクをコピー[\s\S]*CSV/);
  assert.doesNotMatch(await cohort.innerText(), /サイクルタイム P50|CI 成功率/);
  const toolbarGeometry = await page.locator(".tasks-toolbar > *").evaluateAll((nodes) => nodes.map((node) => {
    const box = node.getBoundingClientRect();
    return { top: Math.round(box.top), height: Math.round(box.height) };
  }));
  const centers = new Set(toolbarGeometry.map((box) => Math.round(box.top + box.height / 2)));
  assert.equal(centers.size, 1, "toolbar controls stay on one row: " + JSON.stringify(toolbarGeometry));

  await views.getByRole("button", { name: /^未完了/ }).click();
  await rowCount(page, 5);
  assert.equal(hashParams(page).get("view"), "open");
  const attention = page.getByRole("combobox", { name: "要注意" });
  await attention.selectOption("stale");
  await rowCount(page, 1);
  assert.match(await rows(page).first().innerText(), /task-103/);
  await views.getByRole("button", { name: /^停止/ }).click();
  await rowCount(page, 1);
  await views.getByRole("button", { name: /^すべて/ }).click();
  await attention.selectOption("ciFail");
  await rowCount(page, 4);
  assert.match(await cohort.innerText(), /^4 件 \/ 30 件/);
  assert.equal(await page.getByText(/^ビュー:/).count(), 0, "the selected view is not repeated as a filter chip");
  await views.getByRole("button", { name: /^すべて/ }).click();
  await attention.selectOption("");
  await rowCount(page, 30);

  await filterButton.click();
  await facets.getByRole("group", { name: "担当", exact: true }).getByLabel(/alice/).check();
  await rowCount(page, 15);
  assert.equal(hashParams(page).get("f.owner"), "alice");
  await page.keyboard.press("Escape");
  await page.getByRole("group", { name: "適用中の条件" }).getByText("担当: alice").waitFor();
  await filterButton.click();
  await facets.getByRole("group", { name: "モデル", exact: true }).getByLabel(/claude-5/).check();
  await page.waitForFunction(() => location.hash.includes("f.model=claude-5"));
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "条件をクリア" }).click();
  await rowCount(page, 30);

  await page.getByLabel("検索", { exact: true }).fill("pipeline 3");
  await rowCount(page, 1);
  await page.waitForFunction(() => location.hash.includes("q=pipeline+3") || location.hash.includes("q=pipeline%203"));
  await page.getByLabel("検索", { exact: true }).fill("First sentence of task 7");
  await rowCount(page, 1);
  await page.getByLabel("検索", { exact: true }).fill("");
  await rowCount(page, 30);

  const rowHeight = await rows(page).first().evaluate((el) => el.getBoundingClientRect().height);
  assert.equal(Math.round(rowHeight), 56, "standard rows are two-line 56px list items");
  assert.deepEqual(await normalizedInnerTexts(page.locator(".task-table thead th")), ["タスク", "作成日時", "状態", "現工程", "総経過", "更新"]);
  const firstRow = rows(page).first();
  assert.equal(await firstRow.locator(".row-status").count(), 1, "each row has one status chip");
  assert.match(await firstRow.locator(".task-identifiers").innerText(), /^task-\d+/);
  const updatedBox = await page.locator("tr[data-task-row='task-1'] .col-updated").boundingBox();
  await page.mouse.click(updatedBox.x + updatedBox.width / 2, updatedBox.y + updatedBox.height / 2);
  const excerpt = page.getByRole("complementary", { name: "タスク詳細" }).locator(".excerpt");
  await excerpt.waitFor();
  const lines = await excerpt.evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
  assert.ok(lines <= 2, "excerpt is clamped to two lines: " + lines);
  assert.match(await excerpt.innerText(), /First sentence of task 1\. Second sentence adds detail\./);
  assert.doesNotMatch(await excerpt.innerText(), /Third sentence/);
  await page.getByRole("button", { name: "タスク詳細を閉じる" }).click();

  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "CSV" }).click()]);
  const text = fs.readFileSync(await download.path(), "utf8");
  assert.equal(text.trim().split("\r\n").length, 31);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(f.base).origin });
  await page.getByRole("button", { name: "リンクをコピー" }).click();
  await page.getByRole("button", { name: "コピーしました" }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), page.url());

  await page.getByRole("radio", { name: "レビュー試行" }).click();
  await page.waitForFunction(() => location.hash.includes("target=attempts"));
  await page.locator("table[aria-label='レビュー試行'] tbody tr").first().waitFor();
  assert.equal(await page.locator("table[aria-label='レビュー試行'] tbody tr").count(), 24);
  await page.getByRole("radio", { name: "不合格" }).click();
  await page.waitForFunction(() => document.querySelectorAll("table[aria-label='レビュー試行'] tbody tr").length === 4);
  await page.getByLabel("検索", { exact: true }).fill("no matching task");
  await page.waitForFunction(() => document.querySelectorAll("table[aria-label='レビュー試行'] tbody tr").length === 0);
  await page.getByRole("status").filter({ hasText: "合格率" }).getByText("0 件", { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test("task inspector docks on wide screens, follows the URL, Back closes it and arrows move the selection", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/tasks");
  await rowCount(page, 30);
  const main = page.locator("main");
  const mainWidth = (await main.boundingBox()).width;
  await page.locator(".task-name[data-task-id='task-3']").click();
  const pane = page.getByRole("complementary", { name: "タスク詳細" });
  await pane.waitFor();
  assert.equal(hashParams(page).get("task"), "task-3");
  const box = await pane.boundingBox();
  assert.equal(Math.round(box.width), 480);
  assert.ok((await main.boundingBox()).width < mainWidth, "main content makes room for the docked pane");
  assert.equal(await page.locator("[role=dialog][aria-modal=true]").count(), 0, "the pane is not modal");
  assert.equal(await page.locator("tr[data-task-row='task-3']").getAttribute("aria-selected"), "true");
  const selectedStyle = await page.locator("tr[data-task-row='task-3'] td").first().evaluate((el) => ({
    background: getComputedStyle(el).backgroundColor,
    marker: getComputedStyle(el).boxShadow,
  }));
  assert.notEqual(selectedStyle.background, "rgba(0, 0, 0, 0)", "selected row keeps its tonal fill");
  assert.match(selectedStyle.marker, /inset/, "selected row keeps a leading bar");
  await pane.getByRole("heading", { name: "Fix pipeline 3" }).waitFor();
  assert.deepEqual(await normalizedInnerTexts(pane.locator(".inspector-tabs [role=radio]")), ["状況", "内容", "質問"]);
  const statusCard = pane.locator(".task-current-status");
  await statusCard.getByText("マージ済み", { exact: true }).waitFor();
  await statusCard.getByRole("link", { name: /PR を開く/ }).waitFor();
  await pane.getByRole("region", { name: "工程別の所要時間" }).locator(".gantt-bar span").first().waitFor();
  assert.ok((await pane.locator(".gantt-bar span").count()) >= 3);
  const facts = pane.getByRole("region", { name: "タスク情報" });
  assert.equal(await facts.locator("details").count(), 0, "key facts are not hidden inside details");
  assert.deepEqual(await normalizedInnerTexts(facts.locator(".fact-group h4")), ["進行", "担当", "日時"]);
  assert.match(await facts.innerText(), /現工程[\s\S]*総経過[\s\S]*サイクルタイム[\s\S]*PR 所要時間[\s\S]*レビュー差し戻し[\s\S]*担当[\s\S]*モデル[\s\S]*作成[\s\S]*最終更新/);
  const factColumns = await facts.locator(".fact-list div").first().evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length);
  assert.equal(factColumns, 2, "facts use a single label-value column pair");
  const history = pane.getByRole("region", { name: "作業履歴" });
  const firstItem = async () => (await history.locator("li strong").first().innerText()).trim();
  const newest = await firstItem();
  await history.getByRole("button", { name: /新しい順/ }).click();
  assert.notEqual(await firstItem(), newest);

  await page.keyboard.press("ArrowDown");
  await page.waitForFunction(() => new URLSearchParams(location.hash.split("?")[1]).get("task") !== "task-3");
  const next = hashParams(page).get("task");
  assert.equal(await page.locator(`tr[data-task-row='${next}']`).getAttribute("aria-selected"), "true");
  await page.keyboard.press("ArrowUp");
  await page.waitForFunction(() => new URLSearchParams(location.hash.split("?")[1]).get("task") === "task-3");

  await page.goBack();
  await page.waitForFunction(() => !location.hash.includes("task="));
  await pane.waitFor({ state: "detached" });
  await page.goForward();
  await pane.waitFor();
  await pane.getByRole("button", { name: "タスク詳細を閉じる" }).click();
  await pane.waitFor({ state: "detached" });
  assert.equal(hashParams(page).has("task"), false);
  await page.goto(f.base + "?refresh=0#/analytics?task=task-9");
  await page.getByRole("complementary", { name: "タスク詳細" }).waitFor();
});


test("CI failure inspector leads with the post-merge failure and keeps the selected row visible", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/tasks?view=ciFail&task=task-6");
  await rowCount(page, 4);
  const pane = page.getByRole("complementary", { name: "タスク詳細" });
  await pane.locator(".priority-context strong").getByText("マージ後 CI 失敗", { exact: true }).waitFor();
  assert.doesNotMatch(await pane.locator(".priority-context").innerText(), /マージ後の CI が失敗しています/, "the reason line does not restate the status");
  await pane.locator(".priority-context").getByRole("link", { name: /CI の結果を開く/ }).waitFor();
  const geometry = await page.evaluate(() => {
    const row = document.querySelector("[data-task-row='task-6']").getBoundingClientRect();
    const head = document.querySelector(".task-table thead th").getBoundingClientRect();
    return { rowTop: row.top, rowBottom: row.bottom, headBottom: head.bottom };
  });
  assert.ok(geometry.rowTop >= geometry.headBottom, "selected first row is covered by the table heading");
  assert.equal(Math.round((await pane.boundingBox()).width), 480);
  await page.setViewportSize({ width: 390, height: 844 });
  const mobile = await pane.boundingBox();
  assert.ok(mobile.x >= 0 && mobile.x + mobile.width <= 391, "mobile inspector stays inside the viewport");
});

test("inspector becomes a slide-over sheet below 1200px", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/tasks?task=task-2", { viewport: { width: 1000, height: 800 } });
  const pane = page.getByRole("complementary", { name: "タスク詳細" });
  await pane.waitFor();
  const style = await pane.evaluate((el) => getComputedStyle(el).position);
  assert.equal(style, "fixed");
  const box = await pane.boundingBox();
  assert.ok(box.x + box.width <= 1000 + 1 && box.width <= 480);
  await page.keyboard.press("Escape");
  await pane.waitFor({ state: "detached" });
});

test("inspector content tab shows task and PR bodies and the ask tab pins its composer", async (t) => {
  const config = {
    provider: "apple", model: "apple-intelligence", summary: "off", translation: "off", hasKey: false,
    askProvider: "openai", askModel: "fixture-model", effort: "default", askEffort: "low",
    titleTranslation: { mode: "off", list: { provider: "ollama", model: "qwen3:8b", effort: "default" }, detail: { provider: "ollama", model: "qwen3:8b", effort: "default" } },
    keyStatus: { openai: true, claude: false, gemini: false },
  };
  const ai = { settings: async () => config, save: async () => config, generate: async () => ({ text: "x" }), prepareTaskAsk: async () => null, taskAskApple: true };
  const f = await startDashboard(t, { ai });
  const page = await open(f, "#/tasks?task=task-2");
  const calls = [];
  await page.route("**/api/task-ask?*", (route) => {
    calls.push(route.request().postDataJSON());
    return route.fulfill({ json: { answer: "回答 " + calls.length, sources: ["task", "history"], prUnavailable: false } });
  });
  await page.route("**/api/pr?*", (route) => route.fulfill({ json: { number: 2, title: "PR two", body: "PR body text", state: "MERGED" } }));
  const pane = page.getByRole("complementary", { name: "タスク詳細" });
  await pane.waitFor();
  await pane.getByRole("radio", { name: "内容" }).click();
  assert.equal(hashParams(page).get("pane"), "content");
  await pane.getByText("First sentence of task 2.").first().waitFor();
  await pane.locator("details.fold").filter({ hasText: "関連 PR #2" }).locator("summary").click();
  await pane.getByText("PR body text").waitFor();
  await pane.getByRole("radio", { name: "質問" }).click();
  const textbox = pane.getByRole("textbox", { name: "質問", exact: true });
  await textbox.waitFor();
  const form = pane.locator("form.task-ask-form");
  const paneBox = await pane.boundingBox();
  const formBox = await form.boundingBox();
  assert.ok(Math.abs(formBox.y + formBox.height - (paneBox.y + paneBox.height)) < 4, "composer is pinned to the bottom of the pane");
  await textbox.fill("状況は？");
  await pane.getByRole("button", { name: "送信", exact: true }).click();
  await pane.getByRole("log").getByText("回答 1").waitFor();
  assert.equal(calls[0].taskId, "task-2");
  assert.equal(calls[0].question, "状況は？");
  const after = await form.boundingBox();
  assert.ok(Math.abs(after.y + after.height - (paneBox.y + paneBox.height)) < 4, "composer stays pinned after an answer");
  await pane.getByRole("button", { name: "タスクの内容" }).click();
  await page.waitForFunction(() => new URLSearchParams(location.hash.split("?")[1]).get("pane") === "content");
  await pane.getByRole("radio", { name: "質問" }).click();
  await pane.getByRole("log").getByText("回答 1").waitFor();
});

test("compact mobile rows keep the PR number and current-stage duration fully visible", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/settings?chapter=display", { viewport: { width: 390, height: 844 }, hasTouch: true });
  await page.getByRole("radio", { name: "コンパクト" }).click();
  await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("link", { name: "タスク", exact: true }).click();
  await rowCount(page, 30);
  const row = page.locator("[data-task-row='task-103']");
  await row.locator(".pr-identity").getByText("PR #12345", { exact: true }).waitFor();
  assert.equal(await row.locator(".elapsed-value").innerText(), "1.3 日");
  assert.equal(await row.locator(".col-total").innerText(), "1.3 日");
  const geometry = await row.evaluate((el) => {
    const rect = (node) => {
      const box = node.getBoundingClientRect();
      return { left: box.left, right: box.right, width: box.width };
    };
    const identifiers = el.querySelector(".task-identifiers");
    const elapsedCell = el.querySelector(".col-elapsed");
    const elapsedText = document.createRange();
    elapsedText.selectNodeContents(elapsedCell);
    return {
      cell: rect(el.querySelector(".cell-task")),
      identifiers: { ...rect(identifiers), clientWidth: identifiers.clientWidth, scrollWidth: identifiers.scrollWidth },
      pr: rect(el.querySelector(".pr-identity")),
      elapsed: rect(elapsedText),
      elapsedCell: rect(elapsedCell),
      pageScrollWidth: document.documentElement.scrollWidth,
    };
  });
  assert.ok(geometry.pr.left >= geometry.cell.left - 1, "pr starts inside the task cell: " + JSON.stringify(geometry));
  assert.ok(geometry.pr.right <= geometry.cell.right + 1, "pr ends inside the task cell: " + JSON.stringify(geometry));
  assert.ok(geometry.elapsed.left >= geometry.elapsedCell.left - 1 && geometry.elapsed.right <= geometry.elapsedCell.right + 1, "current-stage elapsed is fully visible in its column: " + JSON.stringify(geometry));
  assert.ok(geometry.identifiers.scrollWidth <= geometry.identifiers.clientWidth + 1, "identifiers are not horizontally clipped: " + JSON.stringify(geometry));
  assert.equal(geometry.pageScrollWidth, 390);
  const coarseRow = await row.evaluate((el) => {
    const rowBox = el.getBoundingClientRect();
    const buttonBox = el.querySelector(".task-name").getBoundingClientRect();
    const buttonStyle = getComputedStyle(el.querySelector(".task-name"));
    return { row: rowBox.height, button: buttonBox.height, rowTop: rowBox.top, buttonTop: buttonBox.top, rowBottom: rowBox.bottom, buttonBottom: buttonBox.bottom, marginTop: buttonStyle.marginTop, marginBottom: buttonStyle.marginBottom };
  });
  assert.equal(Math.round(coarseRow.row), 48, "compact rows are exactly 48px on coarse pointers");
  assert.equal(Math.round(coarseRow.button), 48, "the coarse compact row target is exactly 48px");
  assert.equal(coarseRow.marginTop, "0px", "the coarse target does not overlap upward");
  assert.equal(coarseRow.marginBottom, "0px", "the coarse target does not overlap downward");
  assert.ok(Math.abs(coarseRow.buttonTop - coarseRow.rowTop) <= 1 && Math.abs(coarseRow.buttonBottom - coarseRow.rowBottom) <= 1, "coarse target stays inside the row: " + JSON.stringify(coarseRow));
  await page.getByLabel("検索", { exact: true }).fill("pipe");
  await page.getByRole("group", { name: "適用中の条件" }).waitFor();
  const touchTargets = await page.evaluate(() => Object.fromEntries(Object.entries({
    search: ".tasks-toolbar input",
    filter: ".tasks-toolbar .filters > button",
    target: ".tasks-toolbar .target-switch button",
    view: ".scope-buttons button",
    copy: ".cohort-tools button",
    sort: ".task-table th button",
    clearSearch: ".tasks-toolbar .clear-search",
    removeFilter: ".active-filters .filter-chip button",
    clearFilters: ".active-filters .clear",
  }).map(([name, selector]) => {
    const box = document.querySelector(selector)?.getBoundingClientRect();
    return [name, box ? { width: box.width, height: box.height } : null];
  })));
  for (const [name, box] of Object.entries(touchTargets)) {
    assert.ok(box && box.width >= 48 && box.height >= 48, name + " touch target is at least 48x48: " + JSON.stringify(touchTargets));
  }
});


test("list title translation stays silent, searchable, and retries without moving the table", async (t) => {
  let rejectFirst;
  const firstRequest = new Promise((resolve, reject) => { rejectFirst = reject; });
  let listCalls = 0;
  const ai = titleAi("list", async (input) => {
    if (input.operation === "list-title-translation") {
      listCalls += 1;
      if (listCalls === 1) return firstRequest;
    }
    return { text: "訳 " + input.title };
  });
  const f = await startDashboard(t, { ai });
  const page = await open(f, "#/tasks?q=pipeline%203");
  await rowCount(page, 1);
  const title = page.locator(".task-name[data-task-id='task-3'] .task-title");
  assert.equal((await title.innerText()).trim(), "Fix pipeline 3");
  assert.equal(await page.getByText(/タイトルを翻訳中/).count(), 0, "list translation has no separate progress row");
  const before = await page.evaluate(() => ({
    rowTop: document.querySelector("[data-task-row='task-3']").getBoundingClientRect().top,
    barHeight: document.querySelector(".cohort-bar").getBoundingClientRect().height,
    toolsLeft: document.querySelector(".cohort-tools").getBoundingClientRect().left,
  }));
  rejectFirst(new Error("offline"));
  await page.locator(".title-batch-failure").getByText(/1 件失敗/).waitFor();
  const duringFailure = await page.evaluate(() => ({
    rowTop: document.querySelector("[data-task-row='task-3']").getBoundingClientRect().top,
    barHeight: document.querySelector(".cohort-bar").getBoundingClientRect().height,
    toolsLeft: document.querySelector(".cohort-tools").getBoundingClientRect().left,
  }));
  assert.deepEqual(duringFailure, before, "failure appears inside the existing summary bar");
  await page.locator(".title-batch-failure").getByRole("button", { name: "再試行" }).click();
  await page.waitForFunction(() => document.querySelector(".task-name[data-task-id='task-3'] .task-title")?.textContent === "訳 Fix pipeline 3");
  assert.equal(listCalls, 2);
  const after = await page.evaluate(() => ({
    rowTop: document.querySelector("[data-task-row='task-3']").getBoundingClientRect().top,
    barHeight: document.querySelector(".cohort-bar").getBoundingClientRect().height,
    toolsLeft: document.querySelector(".cohort-tools").getBoundingClientRect().left,
  }));
  assert.deepEqual(after, before, "retry and completion do not move the table");

  const button = page.locator(".task-name[data-task-id='task-3']");
  assert.equal((await button.getAttribute("aria-label")).startsWith("訳 Fix pipeline 3、"), true, "the accessible name matches the rendered translated title");
  await page.getByLabel("検索", { exact: true }).fill("zzzz");
  await rowCount(page, 0);
  await page.getByLabel("検索", { exact: true }).fill("訳 Fix pipeline");
  await rowCount(page, 1);
  await page.getByLabel("検索", { exact: true }).fill("Fix pipeline 3");
  await rowCount(page, 1);
  await page.getByRole("button", { name: "原題を表示" }).click();
  assert.equal((await title.innerText()).trim(), "Fix pipeline 3");
  await page.goto(f.base + "?refresh=0#/tasks?q=pipeline%203");
  await page.reload();
  const preference = page.getByRole("button", { name: "原題を表示", pressed: true });
  await preference.waitFor();
  assert.equal((await title.innerText()).trim(), "Fix pipeline 3");
  await page.getByRole("button", { name: "原題を表示" }).click();
  await page.waitForFunction(() => document.querySelector(".task-name[data-task-id='task-3'] .task-title")?.textContent === "訳 Fix pipeline 3");
});

test("inspector reader title is primary, keeps the original behind disclosure, and retries in place", async (t) => {
  let rejectFirst;
  const firstRequest = new Promise((resolve, reject) => { rejectFirst = reject; });
  let detailCalls = 0;
  const ai = titleAi("detail", async (input) => {
    if (input.operation === "detail-title-translation") {
      detailCalls += 1;
      if (detailCalls === 1) return firstRequest;
    }
    return { text: "訳 " + input.title };
  });
  const f = await startDashboard(t, { ai });
  const page = await open(f, "#/tasks?task=task-3");
  const pane = page.getByRole("complementary", { name: "タスク詳細" });
  await pane.getByRole("heading", { name: "Fix pipeline 3" }).waitFor();
  await pane.locator(".title-skeleton").waitFor();
  assert.equal(await pane.locator("h2").count(), 1, "the inspector has one primary title");
  assert.equal(await pane.getByText(/翻訳中/).count(), 0, "detail loading is silent apart from the reserved skeleton");
  const pendingGeometry = await pane.evaluate((node) => ({
    subline: node.querySelector(".title-subline").getBoundingClientRect().height,
    tabsTop: node.querySelector(".inspector-tabs").getBoundingClientRect().top,
  }));
  rejectFirst(new Error("offline"));
  await pane.locator(".title-error").getByText("翻訳できませんでした").waitFor();
  const failureGeometry = await pane.evaluate((node) => ({
    subline: node.querySelector(".title-subline").getBoundingClientRect().height,
    tabsTop: node.querySelector(".inspector-tabs").getBoundingClientRect().top,
  }));
  assert.deepEqual(failureGeometry, pendingGeometry, "failure uses the reserved title line without shifting tabs");
  await pane.locator(".title-error").getByRole("button", { name: "再試行" }).click();
  await pane.getByRole("heading", { name: "訳 Fix pipeline 3" }).waitFor();
  assert.equal(detailCalls, 2);
  const successGeometry = await pane.evaluate((node) => ({
    subline: node.querySelector(".title-subline").getBoundingClientRect().height,
    tabsTop: node.querySelector(".inspector-tabs").getBoundingClientRect().top,
  }));
  assert.deepEqual(successGeometry, pendingGeometry, "translation swaps in place without shifting tabs");
  assert.equal(await pane.locator("h2").count(), 1, "translation does not add a second heading");
  const original = pane.locator("details.original-title");
  await original.locator("summary").getByText("原題", { exact: true }).waitFor();
  assert.equal(await original.locator("p").isVisible(), false, "the original title starts collapsed");
  await original.locator("summary").click();
  assert.equal(await original.locator("p").isVisible(), true);
  assert.match(await original.locator("p").innerText(), /^Fix pipeline 3$/);
  await pane.getByRole("button", { name: "翻訳情報" }).click();
  const info = page.getByRole("dialog", { name: "翻訳情報" });
  assert.match(await info.innerText(), /自動翻訳/);
  assert.doesNotMatch(await pane.innerText(), /hidden-provider|hidden-model|タイトル翻訳 ·|detail-title-translation/, "provider keys and process names stay out of the reader UI");
});

test("compact rows stay 44px with fine pointers", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/settings?chapter=display", { viewport: { width: 390, height: 844 } });
  await page.getByRole("radio", { name: "コンパクト" }).click();
  await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("link", { name: "タスク", exact: true }).click();
  await rowCount(page, 30);
  const geometry = await page.locator("[data-task-row='task-103']").evaluate((el) => ({
    row: el.getBoundingClientRect().height,
    button: el.querySelector(".task-name").getBoundingClientRect().height,
  }));
  assert.equal(Math.round(geometry.row), 44, "compact rows are 44px with a fine pointer");
  assert.equal(Math.round(geometry.button), 44, "fine-pointer rows do not use overlapping hit targets");
});

test("tasks screen keeps controls and inspector inside a 320px viewport", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/tasks", { viewport: { width: 320, height: 720 }, hasTouch: true });
  await rowCount(page, 30);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  for (const control of [page.getByLabel("検索", { exact: true }), page.getByRole("radio", { name: "レビュー試行" })]) {
    const box = await control.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 320 && box.height >= 48, "toolbar control fits at 320px");
  }
  await page.locator(".task-name[data-task-id='task-1']").click();
  const pane = page.getByRole("complementary", { name: "タスク詳細" });
  await pane.waitFor();
  const box = await pane.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 321, "inspector stays inside 320px: " + JSON.stringify(box));
  for (const locator of [pane.locator(".inspector-tabs button").first(), pane.getByRole("button", { name: "タスク詳細を閉じる" }), pane.locator(".inspector-pr-link")]) {
    const target = await locator.boundingBox();
    assert.ok(target.width >= 48 && target.height >= 48, "inspector touch target is at least 48x48: " + JSON.stringify(target));
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
});

for (const mode of ["manual", "auto"]) {
  test("a task body that starts collapsed is translated once it is opened (" + mode + ")", async (t) => {
    const requests = [];
    const ai = titleAi("off", async (input) => {
      requests.push(input.operation);
      return { text: "本文の訳文" };
    }, mode);
    const f = await startDashboard(t, { ai });
    const page = await open(f, "#/tasks");
    await page.evaluate(() => localStorage.setItem("vega.prefs.v1", JSON.stringify({ drawerDisplay: { task: "collapsed" } })));
    await page.goto("about:blank");
    await page.goto(f.base + "?refresh=0#/tasks?task=task-2&pane=content");
    const fold = page.getByRole("complementary", { name: "タスク詳細" }).locator("details.fold").filter({ hasText: "タスクの内容" });
    await fold.locator("summary").waitFor();
    assert.equal(await fold.evaluate((el) => el.open), false, "the task body starts collapsed");
    assert.deepEqual(requests, [], "a collapsed body is not translated");
    await fold.locator("summary").click();
    if (mode === "manual") await fold.getByRole("button", { name: "AI で翻訳" }).click();
    await fold.getByText("本文の訳文").waitFor();
    assert.deepEqual(requests, ["translation"], "opening the body translates it exactly once");
  });
}

test("narrow task rows keep complete dates and durations in separate scrollable cells", async (t) => {
  const f = await startDashboard(t);
  for (const width of [320, 360, 390, 414, 430, 480, 539, 540]) {
    const page = await open(f, "#/tasks", { viewport: { width, height: 844 }, hasTouch: true });
    await rowCount(page, 30);
    const { tableOverflow, ...geometry } = await page.evaluate(() => {
      const wrap = document.querySelector(".table-wrap");
      const textBox = (node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getBoundingClientRect();
      };
      const inside = (inner, outer) => inner.left >= outer.left - 1 && inner.right <= outer.right + 1 && inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1;
      const apart = (a, b) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
      const heading = wrap.querySelector("th.col-elapsed .th-full");
      const result = { elapsedHeading: heading.getClientRects().length > 0 ? heading.textContent : "", dateMissing: [], dateCut: [], elapsedCut: [], overlapping: [], tableOverflow: wrap.scrollWidth - wrap.clientWidth, pageOverflow: document.documentElement.scrollWidth - innerWidth };
      for (const row of wrap.querySelectorAll("tbody tr")) {
        const id = row.dataset.taskRow;
        const dates = [...row.querySelectorAll(".col-updated, .updated-inline")].filter((node) => node.getClientRects().length > 0);
        const value = row.querySelector(".elapsed-value");
        const total = row.querySelector(".col-total");
        const elapsed = textBox(value);
        if (dates.length !== 1 || !dates[0].matches(".col-updated") || !total.getClientRects().length || !/\d+\/\d+ \d+:\d+/.test(dates[0].textContent)) {
          result.dateMissing.push(id);
          continue;
        }
        const date = textBox(dates[0]);
        if (!inside(date, dates[0].closest("td").getBoundingClientRect())) result.dateCut.push(id);
        if (!inside(elapsed, value.closest("td").getBoundingClientRect())) result.elapsedCut.push(id);
        if (!inside(textBox(total), total.getBoundingClientRect()) || !apart(elapsed, date) || !apart(textBox(total), elapsed) || !apart(textBox(total), date)) result.overlapping.push(id);
      }
      return result;
    });
    assert.deepEqual(geometry, { elapsedHeading: "現工程", dateMissing: [], dateCut: [], elapsedCut: [], overlapping: [], pageOverflow: 0 }, "task cells fit at " + width + "px");
    assert.ok(tableOverflow > 0);
    await page.close();
  }
});

test("narrow phones can switch from elapsed back to update sorting and flip its direction", async (t) => {
  const f = await startDashboard(t);
  const updatedTimes = (page) => page.evaluate(() => [...document.querySelectorAll("table[aria-label='タスク一覧'] tbody tr .col-updated")].map((node) => node.textContent.trim()));
  for (const width of [320, 390, 539]) {
    const page = await open(f, "#/tasks?sort=elapsed:desc", { viewport: { width, height: 844 }, hasTouch: true });
    await rowCount(page, 30);
    const sortButtons = page.getByRole("button", { name: /で並び替え/ });
    assert.deepEqual(await sortButtons.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label")).sort()), ["タスクで並び替え", "更新で並び替え", "状態で並び替え", "現工程で並び替え", "総経過で並び替え"], "each visible header sort has exactly one control at " + width + "px");
    const updated = page.getByRole("button", { name: "更新で並び替え" });
    const updatedHeader = updated.locator("..");
    assert.equal(await updatedHeader.getAttribute("aria-sort"), "none");
    const target = await updated.boundingBox();
    assert.ok(target.width >= 48 && target.height >= 48, JSON.stringify(target));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert.equal(await page.getByLabel("並び順").inputValue(), "stageMinutes:desc");
    const byElapsed = await updatedTimes(page);
    const firstRow = page.locator("[data-task-row]").first();
    assert.match(await firstRow.locator(".col-total").innerText(), /\d/);
    await page.getByRole("button", { name: "総経過で並び替え" }).click();
    await page.waitForFunction(() => new URLSearchParams(location.hash.split("?")[1]).get("sort") === "totalMinutes:desc");
    assert.notDeepEqual(await updatedTimes(page), byElapsed, "total duration sorts independently");
    await page.getByLabel("並び順").selectOption("stageMinutes:desc");
    await updated.click();
    await page.waitForFunction(() => new URLSearchParams(location.hash.split("?")[1]).get("sort") === "at:desc");
    assert.equal(hashParams(page).get("sort"), "at:desc");
    assert.equal(await updatedHeader.getAttribute("aria-sort"), "descending");
    const newestFirst = await updatedTimes(page);
    assert.notDeepEqual(newestFirst, byElapsed, "rows reorder when leaving the elapsed sort");
    await updated.click();
    await page.waitForFunction(() => new URLSearchParams(location.hash.split("?")[1]).get("sort") === "at:asc");
    assert.equal(await updatedHeader.getAttribute("aria-sort"), "ascending");
    assert.notDeepEqual(await updatedTimes(page), newestFirst, "direction flips the row order");
    await page.getByRole("button", { name: "現工程で並び替え" }).click();
    await page.waitForFunction(() => new URLSearchParams(location.hash.split("?")[1]).get("sort") === "stageMinutes:desc");
    assert.equal(await updatedHeader.getAttribute("aria-sort"), "none", "the elapsed sort still works");
    await page.close();
  }
  const wide = await open(f, "#/tasks?sort=elapsed:desc", { viewport: { width: 540, height: 844 }, hasTouch: true });
  await rowCount(wide, 30);
  assert.equal(await wide.getByRole("button", { name: "更新で並び替え" }).count(), 1, "540px keeps only the column header control");
  assert.equal(await wide.locator("th.col-updated button").count(), 1);
  await wide.close();
});

test("430px task lists keep owner and model available in columns and the inspector", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/tasks", { viewport: { width: 430, height: 844 }, hasTouch: true });
  await rowCount(page, 30);
  const row = page.locator("[data-task-row='task-105']");
  await row.locator(".task-name").tap();
  const facts = page.getByRole("region", { name: "タスク情報" });
  await facts.getByText("alice", { exact: true }).waitFor();
  await facts.getByText("gpt-5", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "表示列", exact: true }).tap();
  const dialog = page.getByRole("dialog", { name: "表示する列" });
  for (const [label, value] of [["担当", "alice"], ["モデル", "gpt-5"]]) {
    await dialog.getByRole("checkbox", { name: label, exact: true }).check();
    await row.getByRole("cell", { name: value, exact: true }).waitFor();
  }
  await page.keyboard.press("Escape");
  for (const value of ["alice", "gpt-5"]) {
    const cell = row.getByRole("cell", { name: value, exact: true });
    await cell.scrollIntoViewIfNeeded();
    const box = await cell.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 430);
  }
});

test("Escape closes the translation note first and leaves the inspector open", async (t) => {
  const f = await startDashboard(t, { ai: titleAi("detail", async (input) => ({ text: "訳 " + input.title })) });
  for (const options of [{ viewport: { width: 1440, height: 900 } }, { viewport: { width: 390, height: 844 }, hasTouch: true }]) {
    const page = await open(f, "#/tasks?task=task-3", options);
    const pane = page.getByRole("complementary", { name: "タスク詳細" });
    await pane.getByRole("heading", { name: "訳 Fix pipeline 3" }).waitFor();
    const trigger = pane.getByRole("button", { name: "翻訳情報" });
    await trigger.click();
    const note = page.getByRole("dialog", { name: "翻訳情報" });
    await note.waitFor();
    await page.keyboard.press("Escape");
    await note.waitFor({ state: "detached" });
    const width = options.viewport.width;
    assert.equal(hashParams(page).get("task"), "task-3", "the inspector stays open at " + width + "px");
    assert.equal(await pane.count(), 1, "the inspector stays mounted at " + width + "px");
    assert.equal(await trigger.evaluate((el) => el === document.activeElement), true, "focus returns to the note button at " + width + "px");
    await page.keyboard.press("Escape");
    await pane.waitFor({ state: "detached" });
    await page.close();
  }
});

test("translated-title search states its coverage and translates only the candidates the reader lists", async (t) => {
  const query = "パイプライン";
  const inputs = [];
  const held = [];
  let hold = true;
  const ai = titleAi("list", async (input) => {
    inputs.push(input);
    if (hold) await new Promise((resolve) => held.push(resolve));
    return { text: "訳 " + input.title.replace("pipeline", query) };
  });
  const f = await startDashboard(t, { ai });
  const sentTitles = () => inputs.map((input) => input.title).sort();
  const titlesOf = (ids) => ids.map((id) => f.items.find((item) => item.id === id).title).sort();
  const pipelineIds = f.items.filter((item) => item.title.includes("pipeline")).map((item) => item.id).sort();
  const matched = (page) => page.locator("table[aria-label='タスク一覧'] tbody:not(.search-candidates) tr").evaluateAll((nodes) => nodes.map((node) => node.dataset.taskRow));
  const listed = (page) => page.locator(".search-candidates tr[data-task-row]").evaluateAll((nodes) => nodes.map((node) => node.dataset.taskRow));
  const release = async (page, count) => {
    for (let done = 0; done < count; done += 1) {
      for (let waited = 0; !held.length; waited += 10) {
        assert.ok(waited < 8000, "a title request arrives to be released");
        await page.waitForTimeout(10);
      }
      held.shift()();
    }
  };
  const search = (page) => page.getByLabel("検索", { exact: true });
  const plainEmpty = "条件に合うタスクはありません。";

  const cold = await open(f, "#/tasks?q=" + encodeURIComponent(query));
  const notice = cold.locator(".search-coverage");
  await notice.getByText("タイトルが未翻訳の 30 件は、まだ検索できていません。").waitFor();
  await cold.getByText("原題と翻訳済みのタイトルに一致するタスクはありません。").waitFor();
  assert.equal(await cold.getByText(plainEmpty).count(), 0, "an unsearched list is not reported as having no match");
  assert.match(await cold.locator(".cohort-bar").innerText(), /^0 件 \/ 30 件\s+未翻訳 30 件は未検索/);
  assert.deepEqual(await matched(cold), []);
  await cold.waitForTimeout(400);
  assert.deepEqual(inputs, [], "titles that are not listed are never sent");

  await notice.getByRole("button", { name: "一覧に表示して翻訳" }).focus();
  await cold.keyboard.press("Enter");
  await cold.locator(".search-candidates th").getByText("翻訳待ちの候補 30 件", { exact: true }).waitFor();
  const candidates = await listed(cold);
  assert.equal(candidates.length, 30, "the remaining candidates are listed before they are translated");
  assert.equal(await notice.evaluate((node) => node === document.activeElement), true, "focus moves to the coverage note when its button goes away");
  const snapshots = [];
  for (let done = 0; done < 30; done += 1) {
    await release(cold, 1);
    snapshots.push(await matched(cold));
  }
  await notice.getByText("未翻訳だった候補のタイトルも検索しました。").waitFor();
  const found = await matched(cold);
  assert.deepEqual([...found].sort(), pipelineIds, "all eight matching tasks are found");
  assert.equal(await cold.locator(".search-candidates").count(), 0);
  assert.match(await cold.locator(".cohort-bar").innerText(), /^8 件 \/ 30 件\s+原題を表示/);
  for (const snapshot of snapshots)
    assert.deepEqual(found.filter((id) => snapshot.includes(id)), snapshot, "results only grow, in their final order, while translations arrive");
  assert.deepEqual(sentTitles(), titlesOf(candidates), "each listed title is sent once and nothing else is sent");

  await search(cold).fill("zzzz");
  await cold.getByText(plainEmpty).waitFor();
  assert.equal(await notice.count(), 0, "a fully searched list reports a plain empty result");
  await search(cold).fill("Fix pipeline 3");
  await cold.waitForFunction(() => document.querySelectorAll("table[aria-label='タスク一覧'] tbody tr").length === 1);
  assert.deepEqual(await matched(cold), ["task-3"]);
  await search(cold).fill(query);
  await cold.waitForFunction(() => document.querySelectorAll("table[aria-label='タスク一覧'] tbody tr").length === 8);
  assert.equal(inputs.length, 30, "searching again reuses the translated titles");
  await cold.close();

  inputs.length = 0;
  const filtered = await open(f, "#/tasks?f.owner=alice&q=" + encodeURIComponent(query), { viewport: { width: 360, height: 760 }, hasTouch: true });
  await filtered.locator(".search-coverage").getByText("タイトルが未翻訳の 15 件は、まだ検索できていません。").waitFor();
  const target = await filtered.getByRole("button", { name: "一覧に表示して翻訳" }).boundingBox();
  assert.ok(target.width >= 48 && target.height >= 48 && target.x >= 0 && target.x + target.width <= 360, "the action is a reachable 48px touch target: " + JSON.stringify(target));
  await filtered.getByRole("button", { name: "一覧に表示して翻訳" }).click();
  await filtered.locator(".search-candidates th").getByText("翻訳待ちの候補 15 件", { exact: true }).waitFor();
  assert.deepEqual(await filtered.evaluate(() => {
    const wrap = document.querySelector(".table-wrap");
    return { tableScrolls: wrap.scrollWidth > wrap.clientWidth, candidatesAlign: wrap.querySelector(".search-candidates th").getBoundingClientRect().width === wrap.querySelector("thead th").getBoundingClientRect().width, page: document.documentElement.scrollWidth - innerWidth };
  }), { tableScrolls: true, candidatesAlign: true, page: 0 }, "listed candidates align within the locally scrolling table");
  hold = false;
  held.splice(0).forEach((resolve) => resolve());
  await filtered.locator(".search-coverage").getByText("未翻訳だった候補のタイトルも検索しました。").waitFor();
  const aliceIds = f.items.filter((item) => item.ownerId === "alice").map((item) => item.id);
  assert.deepEqual((await matched(filtered)).sort(), pipelineIds.filter((id) => aliceIds.includes(id)), "the other filters still apply");
  assert.deepEqual(sentTitles(), titlesOf(aliceIds), "only candidates inside the other filters are sent");
  await filtered.close();

  hold = true;
  inputs.length = 0;
  const typing = await open(f, "#/tasks");
  await rowCount(typing, 30);
  await release(typing, 5);
  await typing.waitForFunction(() => [...document.querySelectorAll(".task-title")].filter((node) => node.textContent.startsWith("訳 ")).length === 5);
  await search(typing).fill(query);
  await typing.locator(".search-coverage").getByText("タイトルが未翻訳の 25 件は、まだ検索できていません。").waitFor();
  const partial = await matched(typing);
  assert.ok(partial.length < 8 && partial.every((id) => pipelineIds.includes(id)), "typing mid-flight shows only the matches translated so far: " + partial);
  assert.match(await typing.locator(".cohort-bar").innerText(), new RegExp("^" + partial.length + " 件 / 30 件\\s+未翻訳 25 件は未検索"));
  hold = false;
  held.splice(0).forEach((resolve) => resolve());
  await typing.getByRole("button", { name: "一覧に表示して翻訳" }).click();
  await typing.locator(".search-coverage").getByText("未翻訳だった候補のタイトルも検索しました。").waitFor();
  assert.deepEqual((await matched(typing)).sort(), pipelineIds);
  assert.equal(JSON.stringify(inputs).includes(query), false, "the search text itself is never sent");
  assert.deepEqual(f.errors, []);
});

test("search without list title translation sends nothing and keeps the plain empty result", async (t) => {
  const inputs = [];
  const f = await startDashboard(t, { ai: titleAi("detail", async (input) => { inputs.push(input); return { text: "訳 " + input.title }; }) });
  const page = await open(f, "#/tasks?q=" + encodeURIComponent("パイプライン"));
  await page.getByText("条件に合うタスクはありません。").waitFor();
  assert.match(await page.locator(".cohort-bar").innerText(), /^0 件 \/ 30 件\s+リンクをコピー/);
  assert.equal(await page.locator(".search-coverage, .search-unsearched, .search-candidates").count(), 0);
  await page.getByLabel("検索", { exact: true }).fill("pipeline");
  await rowCount(page, 8);
  assert.equal(await page.locator(".search-coverage, .search-unsearched, .search-candidates").count(), 0);
  assert.deepEqual(inputs, []);
});

test("touch retry for failed list titles stays reachable and restores search matches", async (t) => {
  const requests = [];
  const ai = titleAi("list", async (input) => {
    requests.push(input.title);
    if (input.title === "Fix pipeline 3" && requests.filter((title) => title === input.title).length === 1) throw new Error("offline");
    return { text: "訳 " + input.title.replace("pipeline", "パイプライン") };
  });
  const f = await startDashboard(t, { ai });
  for (const width of [320, 360, 390, 768]) {
    requests.length = 0;
    const page = await open(f, "#/tasks?q=" + encodeURIComponent("パイプライン"), { viewport: { width, height: 756 }, hasTouch: true, isMobile: true, locale: "ja-JP" });
    await page.getByRole("button", { name: /一覧に表示して翻訳/ }).tap();
    const retry = page.getByRole("button", { name: "再試行", exact: true });
    await retry.waitFor();
    await page.waitForTimeout(200);
    await retry.evaluate((node) => {
      const box = node.getBoundingClientRect();
      window.scrollBy(0, box.y - innerHeight * 0.62);
    });
    await page.waitForTimeout(330);
    const hit = await retry.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      return { x, y, width: box.width, height: box.height, left: box.x, right: box.x + box.width, hit: node.contains(document.elementFromPoint(x, y)) };
    });
    assert.ok(hit.width >= 48 && hit.height >= 48 && hit.left >= 0 && hit.right <= width && hit.hit, "retry is a reachable 48px touch target at " + width + "px: " + JSON.stringify(hit));
    const failureBox = await page.locator(".title-batch-failure").evaluate((node) => {
      const box = node.getBoundingClientRect();
      return { left: box.x, right: box.x + box.width };
    });
    assert.ok(failureBox.left >= 0 && failureBox.right <= width, "the failure count stays inside the viewport at " + width + "px: " + JSON.stringify(failureBox));
    assert.match(await page.locator(".search-candidates").innerText(), /翻訳できなかった候補 1 件/);
    assert.doesNotMatch(await page.locator(".tasks-screen").innerText(), /翻訳待ち/);
    assert.match(await page.locator(".search-coverage").innerText(), /候補 1 件のタイトルを翻訳できませんでした。再試行すると訳題も検索できます。/);
    await page.touchscreen.tap(hit.x, hit.y);
    await retry.waitFor({ state: "hidden" });
    await page.locator('[data-task-id="task-3"] .task-title').filter({ hasText: "パイプライン" }).waitFor();
    assert.equal(requests.length, 31, "only the failed visible title is retried at " + width + "px");
    assert.equal(requests.filter((title) => title === "Fix pipeline 3").length, 2);
    await page.close();
  }

  for (const cold of [true, false]) {
    requests.length = 0;
    const query = cold ? "パイプライン" : "pipeline 3";
    const page = await open(f, "#/tasks?q=" + encodeURIComponent(query), { viewport: { width: 320, height: 756 }, locale: "ja-JP" });
    if (cold) await page.getByRole("button", { name: /一覧に表示して翻訳/ }).click();
    const retry = page.getByRole("button", { name: "再試行", exact: true });
    await retry.waitFor();
    const geometry = await retry.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const bar = document.querySelector(".cohort-bar");
      return { left: box.x, right: box.x + box.width, barOverflow: bar.scrollWidth - bar.clientWidth, pageOverflow: document.documentElement.scrollWidth - innerWidth };
    });
    assert.ok(geometry.left >= 0 && geometry.right <= 320 && geometry.barOverflow === 0 && geometry.pageOverflow === 0, "narrow mouse layout keeps retry reachable: " + JSON.stringify(geometry));
    await retry.click();
    await retry.waitFor({ state: "hidden" });
    await page.locator('[data-task-id="task-3"] .task-title').filter({ hasText: "パイプライン" }).waitFor();
    assert.equal(requests.length, cold ? 31 : 2);
    await page.close();
  }
});

test("a failed list title is reported while other titles are still generating, and retry waits for that batch", async (t) => {
  const requests = [];
  const held = [];
  let hold = true;
  const ai = titleAi("list", async (input) => {
    requests.push(input.title);
    if (requests.length === 1) throw new Error("offline");
    if (hold) await new Promise((resolve) => held.push(resolve));
    return { text: "訳 " + input.title.replace("pipeline", "パイプライン") };
  });
  const f = await startDashboard(t, { ai });
  const page = await open(f, "#/tasks?q=" + encodeURIComponent("パイプライン"), { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: "ja-JP" });
  await page.getByRole("button", { name: /一覧に表示して翻訳/ }).tap();
  await page.locator(".failed-candidates th").getByText("翻訳できなかった候補 1 件", { exact: true }).waitFor();
  await page.locator(".search-candidates:not(.failed-candidates) th").getByText("翻訳待ちの候補 29 件", { exact: true }).waitFor();
  assert.match(await page.locator(".title-batch-failure").innerText(), /タイトル 1 件失敗/);
  const retry = page.locator(".title-batch-failure button");
  assert.equal(await retry.getAttribute("aria-disabled"), "true", "retry is unavailable while the batch is still running");
  const failedTitle = requests[0];
  const sentWhileRunning = requests.length;
  await retry.scrollIntoViewIfNeeded();
  const box = await retry.boundingBox();
  assert.ok(box.width >= 48 && box.height >= 48, "the unavailable retry keeps a 48px touch target: " + JSON.stringify(box));
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(200);
  assert.equal(requests.length, sentWhileRunning, "tapping retry while the batch is running sends nothing");
  assert.equal((await retry.innerText()).trim(), "再試行");

  hold = false;
  held.splice(0).forEach((resolve) => resolve());
  await page.locator(".title-batch-failure button[aria-disabled='false']").waitFor();
  await page.locator(".failed-candidates th").getByText("翻訳できなかった候補 1 件", { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator(".tasks-screen").innerText(), /翻訳待ち/);
  assert.equal(requests.length, 30);
  assert.equal(requests.filter((title) => title === failedTitle).length, 1, "the failed title is kept for retry and not resent on its own");
  await retry.tap();
  await page.locator(".search-coverage").getByText("未翻訳だった候補のタイトルも検索しました。").waitFor();
  assert.equal(requests.length, 31);
  assert.equal(requests.filter((title) => title === failedTitle).length, 2);
});

const retryEngines = [
  { engine: "chromium", skip: false },
  { engine: "webkit", skip: !fs.existsSync(webkit.executablePath()) && "Playwright WebKit is not installed" },
];
test("changing the period keeps the scrolled task viewport stable in mobile WebKit", { skip: retryEngines[1].skip }, async (t) => {
  const ai = titleAi("list", async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
    throw new Error("offline");
  });
  const f = await startDashboard(t, { engine: "webkit", ai });
  const page = await open(f, "#/tasks?last=720", {
    isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 },
  });
  const retry = page.locator(".title-batch-failure").getByRole("button", { name: "再試行" });
  const toolbar = page.locator(".tasks-toolbar");
  const scroll = () => page.evaluate(() => scrollY);
  const tap = async (locator) => {
    await locator.waitFor();
    const box = await locator.boundingBox();
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  };
  await retry.waitFor();
  await page.waitForLoadState("networkidle");
  const toolbarHeight = await toolbar.evaluate((node) => node.offsetHeight);
  await page.evaluate(() => scrollTo(0, 460));
  await page.waitForFunction(() => scrollY === 460);

  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  await page.route("**/api/v2/tasks?*", async (route) => {
    await pending;
    await route.continue();
  });
  let loading;
  try {
    await tap(page.locator(".time-trigger"));
    await tap(page.locator(".time-presets").getByText("直近7日", { exact: true }));
    await page.waitForFunction(() => location.hash.includes("last=10080"));
    await rows(page).first().waitFor({ state: "hidden" });
    loading = [await scroll(), await toolbar.evaluate((node) => node.offsetHeight)];
  } finally {
    release();
  }

  await rows(page).first().waitFor();
  await retry.waitFor();
  await page.waitForLoadState("networkidle");
  assert.deepEqual([...loading, await scroll()], [460, toolbarHeight, 460], "scroll during loading, toolbar height during loading, and scroll after translation failure");
});

for (const { engine, skip } of retryEngines) {
  test("repeated taps on the title retry never reach another action or send twice (" + engine + ")", { skip }, async (t) => {
    const failing = "Fix pipeline 3";
    const requests = [];
    let deferred = false;
    let release = () => {};
    const ai = titleAi("list", async (input) => {
      requests.push(input.title);
      if (input.title === failing) {
        if (requests.filter((title) => title === failing).length === 1) throw new Error("offline");
        if (deferred) await new Promise((resolve) => { release = resolve; });
      }
      return { text: "訳 " + input.title.replace("pipeline", "パイプライン") };
    });
    const f = await startDashboard(t, { ai, engine });
    for (const [width, slow] of [[320, true], [320, false], [390, true], [390, false]]) {
      const label = " at " + width + "px with a " + (slow ? "slow" : "fast") + " retry";
      requests.length = 0;
      deferred = slow;
      const page = await open(f, "#/tasks?q=" + encodeURIComponent("パイプライン"), { viewport: { width, height: 756 }, hasTouch: true, isMobile: true, locale: "ja-JP" });
      await page.evaluate(() => {
        window.sideEffects = { copies: 0, downloads: 0 };
        Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => { window.sideEffects.copies += 1; } } });
        HTMLAnchorElement.prototype.click = function () { window.sideEffects.downloads += 1; };
      });
      await page.getByRole("button", { name: /一覧に表示して翻訳/ }).tap();
      const retry = page.locator(".title-batch-failure button");
      await page.locator(".title-batch-failure button:not([aria-disabled='true'])").waitFor();
      const readyColor = await retry.evaluate((node) => getComputedStyle(node).color);
      await retry.evaluate((node) => window.scrollBy(0, node.getBoundingClientRect().y - innerHeight * 0.62));
      await page.waitForTimeout(330);
      const point = await retry.evaluate((node) => {
        const box = node.getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      });
      const layout = () => page.evaluate(() => [...document.querySelectorAll(".title-batch-failure, .title-batch-failure button, .cohort-tools button, .task-table thead th button")].map((node) => {
        const box = node.getBoundingClientRect();
        return [node.className, Math.round(box.x * 10) / 10, Math.round(box.y * 10) / 10, Math.round(box.width * 10) / 10, Math.round(box.height * 10) / 10].join(" ");
      }));
      const state = () => page.evaluate(({ x, y }) => {
        const target = document.elementFromPoint(x, y)?.closest("button, a");
        return {
          ...window.sideEffects,
          original: document.querySelector(".original-toggle").getAttribute("aria-pressed"),
          query: location.hash.split("?")[1],
          otherActionUnderFinger: target && !target.closest(".title-batch-failure") ? target.textContent.trim() : null,
        };
      }, point);
      const quiet = { copies: 0, downloads: 0, original: "false", query: "q=" + encodeURIComponent("パイプライン"), otherActionUnderFinger: null };
      const settledLayout = await layout();
      assert.deepEqual(await state(), quiet);

      await page.touchscreen.tap(point.x, point.y);
      if (slow) {
        await retry.getByText("再試行中", { exact: true }).waitFor();
        assert.equal(await retry.getAttribute("aria-disabled"), "true", "retry is announced as unavailable" + label);
        assert.notEqual(await retry.evaluate((node) => getComputedStyle(node).color), readyColor, "retry looks unavailable" + label);
        assert.equal(await retry.evaluate((node, { x, y }) => node.contains(document.elementFromPoint(x, y)), point), true, "the retry target stays under the finger" + label);
        assert.deepEqual(await layout(), settledLayout, "starting a retry moves nothing" + label);
        await page.touchscreen.tap(point.x, point.y);
        await page.waitForTimeout(150);
        assert.deepEqual(await state(), quiet, "a second tap during the retry does nothing else" + label);
        assert.equal(requests.filter((title) => title === failing).length, 2, "a second tap during the retry sends nothing" + label);
        release();
      } else {
        await page.touchscreen.tap(point.x, point.y);
      }
      await page.locator('[data-task-id="task-3"] .task-title').filter({ hasText: "パイプライン" }).waitFor();
      await page.waitForTimeout(150);
      assert.deepEqual(await state(), quiet, "a tap landing right after the retry succeeds does nothing else" + label);
      assert.deepEqual(await layout(), settledLayout, "a successful retry moves no neighbouring action" + label);
      assert.equal(await retry.isVisible(), false, "the resolved failure offers no further action" + label);
      assert.equal((await page.locator(".title-batch-failure").innerText()).trim(), "再試行で 1 件翻訳しました", "the freed space confirms the retry" + label);
      assert.equal(await page.locator(".title-batch-resolved").evaluate((node) => node.scrollWidth <= node.clientWidth && node.clientWidth > 0), true, "the confirmation fits the space the failure used" + label);
      await page.touchscreen.tap(point.x, point.y);
      await page.waitForTimeout(150);
      assert.deepEqual(await state(), quiet, "a later tap at the same place does nothing else" + label);
      assert.equal(requests.length, 31, "only the failed title is sent again" + label);
      assert.equal(requests.filter((title) => title === failing).length, 2);
      await page.close();
    }
  });
}

test("task list sorts by creation and lifecycle before paging, and restores only display preferences", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/tasks");
  await rowCount(page, 30);
  const ids = () => rows(page).evaluateAll((nodes) => nodes.map((node) => node.dataset.taskRow));
  const expected = [...f.items].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).map((row) => row.id);
  const created = page.getByRole("button", { name: "作成日時で並び替え" });
  await created.click();
  assert.deepEqual(await ids(), [...expected].reverse());
  await created.click();
  assert.deepEqual(await ids(), expected);
  assert.match(await rows(page).first().locator(".col-created").innerText(), /\d+\/\d+ \d+:\d+/);

  const sort = page.getByLabel("並び順");
  await sort.selectOption("stage:asc");
  assert.equal((await ids())[0], "task-105");
  await sort.selectOption("stage:desc");
  assert.equal((await ids())[0], "task-106");
  await sort.selectOption("createdAt:asc");
  await page.getByLabel("表示件数").selectOption("10");
  await rowCount(page, 10);
  assert.deepEqual(await ids(), expected.slice(0, 10));
  await page.getByRole("button", { name: /さらに 10 件/ }).click();
  await rowCount(page, 20);
  assert.deepEqual(await ids(), expected.slice(0, 20));

  await page.getByRole("button", { name: "表示列" }).click();
  const columns = page.getByRole("dialog", { name: "表示する列" });
  assert.equal(await columns.getByLabel("作成日時", { exact: true }).evaluate((node) => node === document.activeElement), true);
  await columns.getByLabel("作成日時", { exact: true }).press("Space");
  await columns.getByLabel("親 PR", { exact: true }).check();
  await page.keyboard.press("Escape");
  assert.equal(await created.count(), 0);
  assert.equal(await page.getByRole("columnheader", { name: /親 PR/ }).count(), 1);
  await page.getByLabel("検索", { exact: true }).fill("pipeline");
  await rowCount(page, 8);

  await page.goto(f.base + "#/tasks");
  await rowCount(page, 10);
  assert.deepEqual(await ids(), expected.slice(0, 10));
  assert.equal(await sort.inputValue(), "createdAt:asc");
  assert.equal(await created.count(), 0);
  assert.equal(await page.getByLabel("検索", { exact: true }).inputValue(), "");

  await page.goto(f.base + "#/tasks?sort=createdAt:desc");
  await rowCount(page, 10);
  assert.deepEqual(await ids(), [...expected].reverse().slice(0, 10));
});

test("phone task lists keep saved views, creation dates and rows in reach", async (t) => {
  const f = await startDashboard(t);
  for (const [width, height, visibleRows] of [[320, 720, 1], [390, 844, 2]]) {
    const page = await open(f, "#/tasks", { viewport: { width, height }, hasTouch: true });
    await rowCount(page, 30);
    const row = rows(page).nth(visibleRows - 1);
    const rowBox = await row.boundingBox();
    assert.ok(rowBox.y + rowBox.height <= height, JSON.stringify(rowBox));
    const views = page.getByRole("combobox", { name: "工程" });
    const options = await views.locator("option[value]:not([value=''])").allTextContents();
    assert.equal(options.length, 5);
    assert.ok(options.every((option) => / \d+$/.test(option)));
    const accessibleOptions = await views.locator("option[aria-label]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label")));
    assert.ok(accessibleOptions.every((option) => /（\d+ 件）$/.test(option)));
    for (const control of [views, page.getByRole("button", { name: "リンクをコピー" }), page.getByRole("button", { name: "CSV" })]) {
      const box = await control.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width && box.width >= 48 && box.height >= 48, JSON.stringify(box));
    }
    const date = row.locator(".col-created");
    assert.equal(await date.count(), 0);
    const trigger = page.getByRole("button", { name: "表示列" });
    await trigger.tap();
    const panel = page.getByRole("dialog", { name: "表示する列" });
    const checkbox = panel.getByRole("checkbox", { name: "作成日時" });
    assert.equal(await checkbox.isChecked(), false);
    const label = panel.locator("label").filter({ hasText: "作成日時" });
    assert.ok((await label.boundingBox()).height >= 48);
    await label.tap();
    assert.equal(await checkbox.isChecked(), true);
    assert.equal(await date.isVisible(), true);
    assert.match(await date.innerText(), /\d+\/\d+ \d+:\d+/);
    await label.tap();
    assert.equal(await date.count(), 0);
    await page.keyboard.press("Escape");
    assert.equal(await trigger.evaluate((node) => node === document.activeElement), true);
    await page.getByRole("combobox", { name: "要注意" }).selectOption("stale");
    await rowCount(page, 1);
    assert.equal(await views.getByRole("option", { name: "起票済み（1 件）", exact: true }).textContent(), "起票済み 1");
    assert.equal(await views.getByRole("option", { name: "着手中（2 件）", exact: true }).textContent(), "着手中 2");
    await views.selectOption("created");
    await rows(page).first().getByText("起票済み", { exact: true }).waitFor();
    await views.selectOption("in-progress");
    await rowCount(page, 2);
    await page.getByRole("radio", { name: "カンバン" }).tap();
    await page.getByRole("region", { name: "着手中 2 件" }).waitFor();
    await views.selectOption("created");
    await page.getByRole("region", { name: "起票済み 1 件" }).waitFor();
    await page.close();
  }
});

test("review sorting, associated task data and list preferences work at phone widths", async (t) => {
  const f = await startDashboard(t);
  for (const width of [320, 390]) {
    const page = await open(f, "#/tasks", { viewport: { width, height: 844 }, hasTouch: true });
    await rowCount(page, 30);
    const sort = page.getByLabel("並び順");
    await sort.selectOption("createdAt:asc");
    assert.equal(await rows(page).first().getAttribute("data-task-row"), "task-103");
    await sort.selectOption("createdAt:desc");
    assert.equal(await rows(page).first().getAttribute("data-task-row"), "task-105");
    const reviews = page.getByRole("radio", { name: "レビュー試行" });
    await reviews.tap();
    const table = page.getByRole("table", { name: "レビュー試行" });
    await table.locator("tbody tr").first().waitFor();
    const search = page.getByLabel("検索", { exact: true });
    for (const control of [sort, reviews, search, page.getByRole("button", { name: "表示列" }), page.getByLabel("表示件数")]) {
      const box = await control.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width && box.height >= 48, JSON.stringify(box));
    }
    await sort.selectOption("createdAt:asc");
    assert.equal(await table.locator("tbody tr").first().getAttribute("data-task-row"), "task-24");
    await sort.selectOption("jobId:asc");
    assert.equal(await table.locator("tbody tr").first().getAttribute("data-task-row"), "task-1");
    await page.getByRole("button", { name: "表示列" }).tap();
    const columns = page.getByRole("dialog", { name: "表示する列" });
    await columns.getByLabel("タスク", { exact: true }).check();
    await columns.getByLabel("作成日時", { exact: true }).check();
    await page.keyboard.press("Escape");
    assert.match(await table.locator("tbody tr").first().innerText(), /Improve widget 1/);
    assert.match(await table.locator("tbody tr").first().locator(".col-created").innerText(), /\d+\/\d+ \d+:\d+/);
    await page.getByLabel("表示件数").selectOption("10");
    await page.goto(f.base + "#/tasks");
    await table.locator("tbody tr").first().waitFor();
    assert.equal(await table.locator("tbody tr").count(), 10);
    assert.equal(await sort.inputValue(), "jobId:asc");
    assert.equal(await table.getByRole("columnheader", { name: /作成日時/ }).count(), 1);
    await page.goto(f.base + "#/tasks?view=stale");
    await rowCount(page, 1);
    assert.equal(await sort.inputValue(), "createdAt:desc");
    assert.equal(await page.getByLabel("表示件数").inputValue(), "50");
    await page.close();
  }
});

test("phone select captions fit in Chrome and WebKit for task and review lists", async (t) => {
  for (const engine of ["chromium", "webkit"]) {
    const f = await startDashboard(t, { engine });
    const staleTask = f.items.find((item) => item.id === "task-103");
    for (let i = 0; i < 122; i++) f.items.push({ ...staleTask, id: "task-stale-" + i });
    for (const width of [320, 390]) {
      const page = await open(f, "#/tasks", { viewport: { width, height: 844 }, hasTouch: true, isMobile: true });
      const checkFit = async () => {
        await page.evaluate(() => document.fonts.ready);
        const clipped = await page.locator(".task-list-controls select:visible, .scope-refinements select:visible").evaluateAll((selects) => {
          const canvas = document.createElement("canvas").getContext("2d");
          return selects.flatMap((select) => {
            const style = getComputedStyle(select);
            canvas.font = style.fontWeight + " " + style.fontSize + " " + style.fontFamily;
            const available = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
            return [...select.options].filter((option) => canvas.measureText(option.label).width > available)
              .map((option) => option.label);
          });
        });
        assert.deepEqual(clipped, [], engine + " at " + width + "px: " + page.url());
      };

      await rowCount(page, 50);
      const sort = page.getByRole("combobox", { name: "並び順" });
      const scope = page.getByRole("group", { name: "タスクの状態" });
      assert.deepEqual(await normalizedInnerTexts(scope.getByRole("button")), ["すべて 152", "未完了 127", "マージ済み 24", "停止 1"]);
      for (const button of await scope.getByRole("button").all()) {
        const box = await button.boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= width + 0.5 && box.width >= 48 && box.height >= 48, JSON.stringify(box));
        const text = await button.evaluate((node) => {
          const box = node.getBoundingClientRect();
          return [...node.children].map((child) => {
            const range = document.createRange();
            range.selectNodeContents(child);
            const label = range.getBoundingClientRect();
            return { text: child.textContent, left: label.left - box.left, right: box.right - label.right };
          });
        });
        assert.ok(text.every(({ left, right }) => left >= 0 && right >= 0), JSON.stringify(text));
      }
      await page.getByRole("combobox", { name: "要注意" }).selectOption("stale");
      await page.getByRole("status").filter({ hasText: /^123 件/ }).waitFor();
      for (const [direction, name, arrow] of [["asc", "昇順", "↑"], ["desc", "降順", "↓"]]) {
        await sort.selectOption("prMinutes:" + direction);
        assert.equal(await sort.getByRole("option", { name: "PR 所要時間の" + name, exact: true }).textContent(), "PR所要 " + arrow);
      }
      await checkFit();

      await page.getByRole("radio", { name: "レビュー試行" }).tap();
      await page.getByRole("table", { name: "レビュー試行" }).locator("tbody tr").first().waitFor();
      await sort.selectOption("createdAt:desc");
      assert.equal(await sort.getByRole("option", { name: "作成日時の新しい順", exact: true }).textContent(), "作成日時 ↓");
      await checkFit();
      await page.close();
    }
  }
});

test("creation sort handles epoch and ISO timestamps, stable ties and missing dates", async (t) => {
  const f = await startDashboard(t);
  const page = await f.browser.newPage();
  await page.route("**/api/v2/tasks?*", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const ids = ["task-1", "task-2", "task-3", "task-4", "task-5"];
    const dates = [null, f.now - 1000, new Date(f.now - 2000).toISOString(), new Date(f.now - 1000).toISOString(), "invalid"];
    const items = ids.map((id, index) => ({
      ...body.items.find((row) => row.id === id),
      createdAt: dates[index],
      at: f.now + index,
    }));
    await route.fulfill({ response, json: { ...body, items, total: items.length, nextCursor: null } });
  });

  await page.goto(f.base + "#/tasks?sort=createdAt:asc");
  await rowCount(page, 5);
  const ids = () => rows(page).evaluateAll((nodes) => nodes.map((node) => node.dataset.taskRow));
  assert.deepEqual(await ids(), ["task-3", "task-2", "task-4", "task-1", "task-5"]);
  const dates = await normalizedInnerTexts(page.locator("tbody td.col-created"));
  assert.match(dates[0], /\d+\/\d+ \d+:\d+/);
  assert.equal(dates[1], dates[2]);
  assert.deepEqual(dates.slice(3), ["—", "—"]);
  await page.getByLabel("並び順").selectOption("createdAt:desc");
  assert.deepEqual(await ids(), ["task-2", "task-4", "task-3", "task-1", "task-5"]);
});

test("clearing task drilldowns keeps the task list and preserves the saved review list", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/tasks");
  const taskTable = page.getByRole("table", { name: "タスク一覧", exact: true });
  const reviewTable = page.getByRole("table", { name: "レビュー試行", exact: true });
  await page.getByRole("radio", { name: "レビュー試行", exact: true }).click();
  await reviewTable.waitFor();

  const visit = (hash) => page.goto(f.base + hash);
  const cleared = async () => {
    await page.waitForURL(f.base + "#/tasks");
    await taskTable.waitFor();
  };
  await visit("#/tasks?view=open");
  await taskTable.waitFor();
  await page.getByRole("group", { name: "タスクの状態" }).getByRole("button", { name: /^すべて \d+$/ }).click();
  await cleared();
  await page.goBack();
  await page.waitForURL(f.base + "#/tasks?view=open");
  await taskTable.waitFor();
  await page.goForward();
  await cleared();

  await visit("#/tasks?q=pipeline");
  await taskTable.waitFor();
  await page.getByRole("button", { name: "検索を消去", exact: true }).click();
  await cleared();

  await visit("#/tasks?task=task-3");
  await taskTable.waitFor();
  await page.getByRole("button", { name: "タスク詳細を閉じる", exact: true }).click();
  await cleared();

  await page.getByRole("link", { name: "概要", exact: true }).click();
  await page.waitForURL(f.base + "#/overview");
  await page.getByRole("link", { name: "タスク", exact: true }).click();
  await reviewTable.waitFor();
  assert.equal(hashParams(page).get("target"), "attempts");
});

test("chosen review columns are readable and persist at phone widths", async (t) => {
  const fields = [
    ["実行", /^task-1$/],
    ["ジョブ", /^job-1$/],
    ["タスク", /^Improve widget 1$/],
    ["作成日時", /\d+\/\d+ \d+:\d+/],
    ["試行", /^1$/],
    ["結果", /^合格$/],
    ["モデル", /^claude-5$/],
    ["日時", /\d+\/\d+ \d+:\d+/],
  ];
  for (const engine of ["chromium", "webkit"]) {
    const f = await startDashboard(t, { engine });
    for (const width of [320, 390]) {
      const page = await open(f, "#/tasks", { viewport: { width, height: 844 }, hasTouch: true, isMobile: true });
      await rowCount(page, 30);
      await page.getByRole("radio", { name: "レビュー試行" }).tap();
      await page.getByLabel("並び順").selectOption("jobId:asc");
      const table = page.getByRole("table", { name: "レビュー試行", exact: true });
      const chooser = page.getByRole("button", { name: "表示列" });
      const dialog = page.getByRole("dialog", { name: "表示する列" });
      const firstRow = table.locator("tbody tr").first();
      const checkColumns = async (selected) => {
        await firstRow.waitFor();
        assert.deepEqual(await normalizedInnerTexts(table.locator("th:visible")), selected.map(([label]) => label));
        assert.equal(await firstRow.getByRole("cell").count(), selected.length);
        for (const [index, [label, value]] of selected.entries()) {
          const header = table.getByRole("columnheader", { name: label + "で並び替え", exact: true });
          const cell = firstRow.getByRole("cell").nth(index);
          for (const element of [header, cell]) {
            await element.scrollIntoViewIfNeeded();
            const box = await element.boundingBox();
            assert.ok(box && box.x >= -1 && box.x + box.width <= width + 1, label + " at " + width + "px");
          }
          assert.match((await cell.innerText()).trim(), value, label);
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      };

      await chooser.tap();
      assert.equal(await dialog.getByRole("checkbox", { name: "ジョブ", exact: true }).isChecked(), true);
      for (const [label] of fields.slice(1)) await dialog.getByRole("checkbox", { name: label, exact: true }).check();
      await page.keyboard.press("Escape");
      await checkColumns(fields);
      await chooser.press("Enter");
      for (const [label] of fields.slice(1)) await dialog.getByRole("checkbox", { name: label, exact: true }).uncheck();
      await page.keyboard.press("Escape");
      await page.reload();
      await checkColumns(fields.slice(0, 1));
      await chooser.tap();
      for (const [label] of fields.slice(1)) await dialog.getByRole("checkbox", { name: label, exact: true }).check();
      await page.keyboard.press("Escape");
      await page.reload();
      await checkColumns(fields);
      await page.close();
    }
  }
});

test("saved task columns gain total duration and can toggle both duration columns independently", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/tasks");
  await page.evaluate(() => localStorage.setItem("vega.prefs.v1", JSON.stringify({
    taskLists: { tasks: { columns: ["title", "stage", "elapsed", "stageMinutes", "at"], sort: "elapsed:asc" } },
  })));
  await page.reload();
  await rowCount(page, 30);
  assert.deepEqual(await normalizedInnerTexts(page.locator(".task-table thead th")), ["タスク", "状態", "現工程", "総経過", "更新"]);
  assert.equal(await page.getByLabel("並び順").inputValue(), "stageMinutes:asc");
  const merged = page.locator("[data-task-row='task-1']");
  assert.equal(await merged.locator(".elapsed-value").innerText(), "—");
  const total = await merged.locator(".total-value").innerText();
  assert.match(total, /\d/);
  await merged.getByRole("button").first().click();
  const facts = page.getByRole("region", { name: "タスク情報" });
  assert.match(await facts.innerText(), /現工程\s+—/);
  assert.equal(await facts.getByText("総経過", { exact: true }).locator("..").locator("dd").innerText(), total);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "表示列" }).click();
  const chooser = page.getByRole("dialog", { name: "表示する列" });
  await chooser.getByRole("checkbox", { name: "総経過", exact: true }).press("Space");
  assert.equal(await chooser.getByRole("checkbox", { name: "現工程", exact: true }).isChecked(), true);
  await page.keyboard.press("Escape");
  await page.reload();
  await rowCount(page, 30);
  assert.equal(await page.getByRole("columnheader", { name: /総経過/ }).count(), 0);
  assert.equal(await page.getByRole("columnheader", { name: /現工程/ }).count(), 1);
});

test("task Ask displays incremental answers on desktop and mobile and retries after stop", async (t) => {
  const calls = [];
  const { createAI } = await import("./ai.mjs");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "vega-task-stream-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ai = createAI({ root, env: { PLATFORM: "linux" } });
  await ai.save({
    provider: "ollama", model: "qwen3:8b", summary: "off", translation: "off",
    askProvider: "openai", askModel: "gpt-5.4-mini", keyChanges: { openai: "fixture-key" },
  });
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, options) => {
    if (url !== "https://api.openai.com/v1/responses") return fetch(url, options);
    const { signal } = options;
    const payload = JSON.parse(options.body);
    assert.equal(payload.stream, true);
    const gate = Promise.withResolvers();
    calls.push({ input: payload.input, gate, signal });
    const encode = (event) => new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n");
    const delta = (text) => encode({ type: "response.output_text.delta", delta: text });
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(delta("最初の回答。"));
        signal.addEventListener("abort", () => {
          controller.error(signal.reason);
          gate.resolve();
        }, { once: true });
      },
      async pull(controller) {
        const ending = await gate.promise;
        if (signal.aborted) return;
        if (ending === "error") controller.enqueue(encode({ type: "error" }));
        if (ending === "done") {
          controller.enqueue(delta("続きです。"));
          controller.enqueue(encode({ type: "response.completed", response: { status: "completed" } }));
        }
        controller.close();
      },
    }), { headers: { "Content-Type": "text/event-stream" } });
  });
  const f = await startDashboard(t, { ai });
  for (const width of [1200, 390]) {
    const page = await open(f, "#/tasks?task=task-2&pane=ask", { viewport: { width, height: 844 }, hasTouch: width === 390 });
    const question = page.getByRole("textbox", { name: "質問", exact: true });
    const answer = page.locator(".task-ask-answer");
    await page.getByRole("combobox", { name: "使用するモデル" }).selectOption("configured");
    await question.fill("状況は？");
    await page.getByRole("button", { name: "送信", exact: true }).click();
    await answer.getByText("最初の回答。", { exact: true }).waitFor({ timeout: 5000 });
    const stopped = calls.at(-1);
    await page.getByRole("button", { name: "停止", exact: true }).click();
    await answer.waitFor({ state: "detached" });
    assert.equal(await question.inputValue(), "状況は？");
    await page.getByRole("button", { name: "再試行", exact: true }).click();
    await answer.getByText("最初の回答。", { exact: true }).waitFor();
    assert.equal(stopped.signal.aborted, true);
    assert.deepEqual(calls.at(-1).input.map(({ role }) => role), ["user", "user"]);
    assert.equal(calls.at(-1).input.at(-1).content, "状況は？");
    for (const ending of ["error", "eof"]) {
      calls.at(-1).gate.resolve(ending);
      await page.getByRole("alert").filter({ hasText: "回答を取得できませんでした" }).waitFor();
      await answer.waitFor({ state: "detached" });
      await page.getByRole("button", { name: "再試行", exact: true }).click();
      await answer.getByText("最初の回答。", { exact: true }).waitFor();
      assert.deepEqual(calls.at(-1).input.map(({ role }) => role), ["user", "user"]);
      assert.equal(calls.at(-1).input.at(-1).content, "状況は？");
    }
    calls.at(-1).gate.resolve("done");
    await answer.getByText("最初の回答。続きです。", { exact: true }).waitFor();
    await page.getByRole("button", { name: "コピー", exact: true }).waitFor();
    await page.close();
  }
});

test("status saved views and facets replace stage constraints and retain other filters", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/tasks?f.stage=created&f.owner=alice&q=open&sort=title%3Aasc");
  await rowCount(page, 1);
  const views = page.getByRole("group", { name: "タスクの状態" });
  const stagesPicker = page.getByRole("combobox", { name: "工程" });
  await stagesPicker.selectOption("in-progress");
  await page.waitForFunction(() => document.querySelector("tbody tr")?.textContent.includes("task-101"));
  assert.equal(hashParams(page).get("f.stage"), null);
  for (const [key, value] of [["f.owner", "alice"], ["q", "open"], ["sort", "title:asc"]])
    assert.equal(hashParams(page).get(key), value);

  await page.getByRole("button", { name: /^フィルター/ }).click();
  const stages = page.getByRole("group", { name: "状態", exact: true });
  assert.deepEqual(await normalizedInnerTexts(stages.locator("li")), [
    "起票済み 1", "ベース確認済み 0", "着手中 1", "レビュー待ち 1", "マージ待ち 0", "マージ済み 0", "停止 0",
  ]);
  assert.ok(await stages.locator("ul").evaluate((list) => list.scrollHeight <= list.clientHeight));
  assert.equal(await stages.getByLabel(/着手中/).isChecked(), true);
  await stages.getByLabel(/ベース確認済み/).check();
  await rowCount(page, 1);
  await stages.getByLabel(/着手中/).uncheck();
  await rowCount(page, 0);
  assert.equal(hashParams(page).get("view"), null);
  await stages.getByLabel(/起票済み/).check();
  await rowCount(page, 1);
  assert.equal(hashParams(page).get("f.stage"), "base-result-recorded,created");
  await page.keyboard.press("Escape");
  await views.getByRole("button", { name: "停止 0", exact: true }).click();
  await page.getByRole("button", { name: /^フィルター/ }).click();
  await stages.getByLabel(/着手中/).check();
  await rowCount(page, 1);
  assert.equal(hashParams(page).get("view"), null);
  assert.equal(hashParams(page).get("f.stage"), "stopped,in-progress");
  await page.keyboard.press("Escape");
  await page.getByRole("radio", { name: "カンバン" }).click();
  await stagesPicker.selectOption("created");
  await page.getByRole("region", { name: "起票済み 1 件" }).waitFor();
  assert.equal(await page.getByRole("region", { name: "着手中 1 件" }).count(), 0);
  assert.equal(await page.getByLabel("表示する列").count(), 0);
});

test("desktop task board follows horizontal wheel scrolling and keeps visible stage choices", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/tasks", { viewport: { width: 1024, height: 850 } });
  await page.getByRole("radio", { name: "カンバン" }).click();
  const picker = page.getByLabel("表示する列");
  const track = page.getByRole("group", { name: "タスクのカンバン" });
  assert.equal(await picker.inputValue(), "created");
  const box = await track.boundingBox();
  await page.mouse.move(box.x + 150, box.y + 90);
  await page.mouse.wheel(2500, 0);
  await page.waitForFunction(() => {
    const track = document.querySelector(".board-track");
    return track.scrollLeft > 0 && track.scrollLeft >= track.scrollWidth - track.clientWidth - 1;
  });
  assert.equal(await picker.inputValue(), "review-passed");

  const beforeJump = page.url();
  await picker.selectOption("created");
  await page.waitForFunction(() => document.querySelector(".board-track").scrollLeft === 0);
  await picker.selectOption("stopped");
  await page.waitForFunction(() => {
    const track = document.querySelector(".board-track");
    const lane = track.querySelector('[data-stage="stopped"]');
    return lane.getBoundingClientRect().right <= track.getBoundingClientRect().right + 1;
  });
  assert.equal(await picker.inputValue(), "stopped");
  assert.equal(page.url(), beforeJump);
  assert.equal(await track.getByRole("region").count(), 6);
  await page.goto(f.base + "#/tasks?f.stage=created,in-progress,checks-passed,review-passed");
  await track.getByRole("region", { name: "起票済み 1 件" }).waitFor();
  await page.setViewportSize({ width: 1280, height: 850 });
  await picker.waitFor({ state: "hidden" });
  await track.getByRole("button", { name: /Open work task-101/ }).click();
  await page.getByRole("complementary", { name: "タスク詳細" }).waitFor();
  await picker.waitFor({ state: "visible" });
  await page.getByRole("button", { name: "タスク詳細を閉じる" }).click();
  await picker.waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 1024, height: 850 });
  await picker.waitFor({ state: "visible" });
});

test("task board groups the full result and preserves the list preference", async (t) => {
  const f = await startDashboard(t);
  for (let i = 1; i <= 55; i++) {
    const id = 200 + i;
    const mergedAt = new Date(f.now - i * 60_000).toISOString();
    f.items.push({
      ...f.items[0], id: "task-" + id, title: "Backlog " + i, pr: id, updatedAt: mergedAt,
      landing: { prNumber: id, mergedAt, mergeCommitSha: "sha-" + id },
    });
  }
  const page = await open(f, "#/tasks");
  const boardToggle = (p) => p.getByRole("radio", { name: "カンバン" });
  const lane = (p, name) => p.getByRole("region", { name });
  await rowCount(page, 50);
  await boardToggle(page).click({ timeout: 2000 });
  assert.equal(await page.getByLabel("表示件数").count(), 0);
  assert.equal(await page.getByRole("button", { name: "表示列" }).count(), 0);
  const merged = lane(page, "マージ済み 79 件");
  const stopped = lane(page, "停止 1 件");
  await stopped.getByRole("button", { name: /Stopped work/ }).waitFor();
  if (process.env.BOARD_EVIDENCE) {
    await page.waitForFunction(() => document.querySelector(".task-layout-switch [aria-checked='true']")?.textContent === "カンバン");
    await page.screenshot({ path: process.env.BOARD_EVIDENCE + "/desktop.png", animations: "disabled" });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.reload();
    await stopped.getByRole("button", { name: /Stopped work/ }).waitFor();
    await page.screenshot({ path: process.env.BOARD_EVIDENCE + "/desktop-dark.png", animations: "disabled" });
  }
  await merged.getByRole("button", { name: /さらに/ }).click();
  assert.ok(await merged.getByRole("button", { name: /Backlog/ }).count() > 12);
  await page.getByLabel("並び順").selectOption("title:asc");
  const first = merged.getByRole("button").first();
  await first.getByText("Backlog 1", { exact: true }).waitFor();
  const inProgress = lane(page, "着手中 2 件");
  await inProgress.getByRole("button", { name: /Open work task-101/ }).click();
  await page.getByRole("complementary", { name: "タスク詳細" }).waitFor();
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction(() => location.hash.includes("task=task-102"));
  await page.keyboard.press("ArrowDown");
  assert.equal(hashParams(page).get("task"), "task-102", "inspector navigation stays inside the displayed lane");
  await page.getByRole("button", { name: "タスク詳細を閉じる" }).click();
  await page.getByLabel("検索", { exact: true }).fill("Stopped work");
  const card = stopped.getByRole("button", { name: /Stopped work/ });
  await card.waitFor();
  await merged.waitFor({ state: "hidden" });
  assert.match(await card.innerText(), /現工程[\s\S]*総経過/);
  await card.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("complementary", { name: "タスク詳細" }).waitFor();
  await page.getByRole("button", { name: "タスク詳細を閉じる" }).click();
  await page.waitForFunction(() => document.activeElement?.dataset.taskId === "task-106");
  await page.reload();
  assert.equal(await boardToggle(page).getAttribute("aria-checked"), "true");
  await card.waitFor();
  await page.getByRole("radio", { name: "レビュー試行" }).click();
  await boardToggle(page).waitFor({ state: "hidden" });
  await page.getByRole("table").waitFor();
  await page.getByRole("radio", { name: "タスク", exact: true }).click();
  await card.waitFor();

  for (const width of [320, 390, 430]) {
    const phone = await open(f, "#/tasks", { viewport: { width, height: 844 }, isMobile: true, hasTouch: true });
    await boardToggle(phone).tap();
    const picker = phone.getByLabel("表示する列");
    await phone.waitForFunction(() => document.querySelector("#board-lane-picker").value === "in-progress");
    if (width === 390) {
      if (process.env.BOARD_EVIDENCE) await phone.screenshot({ path: process.env.BOARD_EVIDENCE + "/phone-in-progress.png", animations: "disabled" });
      const track = phone.getByRole("group", { name: "タスクのカンバン" });
      await track.scrollIntoViewIfNeeded();
      const box = await track.boundingBox();
      const session = await phone.context().newCDPSession(phone);
      const x = Math.round(box.x + box.width * 0.82);
      const y = Math.round(box.y + 65);
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (let distance = 30; distance <= 270; distance += 30) {
        await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x - distance, y }] });
      }
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await phone.waitForFunction(() => document.querySelector("#board-lane-picker").value === "checks-passed");
      await picker.selectOption("merged");
      await lane(phone, "マージ済み 79 件").getByRole("button", { name: /さらに/ }).click();
      await picker.selectOption("stopped");
      const target = lane(phone, "停止 1 件").getByRole("button", { name: /Stopped work/ });
      await target.waitFor();
      const position = await target.boundingBox();
      assert.ok(position.y >= 0 && position.y < 844, "the short lane is visible after leaving a long lane");
    }
    await picker.selectOption("in-progress");
    assert.equal(await picker.inputValue(), "in-progress");
    await picker.selectOption("stopped");
    await lane(phone, "停止 1 件").getByRole("button", { name: /Stopped work/ }).tap();
    await phone.getByRole("complementary", { name: "タスク詳細" }).waitFor();
    await phone.getByRole("button", { name: "タスク詳細を閉じる" }).tap();
    assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.BOARD_EVIDENCE) await phone.screenshot({ path: process.env.BOARD_EVIDENCE + "/phone-" + width + ".png" });
    await phone.close();
  }
  assert.deepEqual(f.errors, []);
});

for (const engine of ["chromium", "webkit"]) {
  test("merged scope replaces legacy unfinished status across history (" + engine + ")", async (t) => {
    const f = await startDashboard(t, { engine });
    const page = await open(f, "#/tasks?view=open&f.stage=merged&f.ci=failure&last=1440", {
      viewport: { width: 320, height: 720 }, hasTouch: true,
    });
    const scope = page.getByRole("group", { name: "タスクの状態" });
    const merged = scope.getByRole("button", { name: /^マージ済み/ });
    await rowCount(page, 4);
    assert.equal(await merged.getAttribute("aria-pressed"), "true");
    assert.match(await merged.innerText(), /4/);
    await rows(page).first().getByText("マージ済み", { exact: true }).waitFor();
    await rows(page).first().getByText("マージ後 CI 失敗", { exact: true }).waitFor();
    await scope.getByRole("button", { name: /^未完了/ }).tap();
    await rowCount(page, 0);
    await page.getByRole("button", { name: "すべての条件をクリア" }).waitFor();
    assert.equal(hashParams(page).get("f.ci"), "failure");
    assert.equal(hashParams(page).get("last"), "1440");
    await page.goBack();
    await rowCount(page, 4);
    await page.reload();
    await rowCount(page, 4);
    assert.equal(await merged.getAttribute("aria-pressed"), "true");
  });
}

test("throughput, legacy links and palette share merged status and the chosen period", async (t) => {
  const f = await startDashboard(t);
  f.items.find(({ id }) => id === "task-24").updatedAt = new Date(f.now - 5 * 60_000).toISOString();
  const page = await open(f, "#/overview?last=1440");
  await page.getByRole("link", { name: /スループット/ }).click();
  const scope = page.getByRole("group", { name: "タスクの状態" });
  const selected = (name) => scope.getByRole("button", { name, pressed: true });
  await selected("マージ済み 24").waitFor();
  await rowCount(page, 24);
  await rows(page).first().locator(".task-name").click();
  await page.getByRole("complementary", { name: "タスク詳細" }).waitFor();
  await page.goBack();
  await selected("マージ済み 24").waitFor();

  await page.goto(f.base + "#tasks/merged?last=20");
  await selected("マージ済み 0").waitFor();
  await page.getByRole("button", { name: "すべての条件をクリア" }).click();
  await selected(/^すべて [1-9]/).waitFor();
  assert.equal(hashParams(page).get("last"), "20");
  await page.getByRole("radio", { name: "レビュー試行" }).click();
  await page.getByRole("table", { name: "レビュー試行" }).waitFor();
  assert.equal(await scope.count(), 0);
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "コマンド検索" });
  await palette.getByRole("combobox").fill("マージ済み");
  await palette.getByRole("option", { name: "タスク · マージ済み" }).click();
  await selected("マージ済み 0").waitFor();
  assert.equal(hashParams(page).get("last"), "20");
  await scope.getByRole("button", { name: /^すべて/ }).click();
  await selected(/^すべて [1-9]/).waitFor();
  await page.reload();
  await selected(/^すべて [1-9]/).waitFor();
});
