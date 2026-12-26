const test = require("node:test");
const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const { devices, webkit } = require("playwright-core");
const { startDashboard, open } = require("./browser-fixture.cjs");

const DAY = 86_400_000;
const phoneWidths = [320, 375, 390, 430];
const engines = [
  { name: "Chrome", engine: "chromium", skip: false },
  { name: "WebKit iPhone", engine: "webkit", skip: !existsSync(webkit.executablePath()) && "Playwright WebKit is not installed" },
];

function shellState() {
  const box = (el) => {
    const rect = el.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height };
  };
  const bar = (selector) => {
    const el = document.querySelector(selector);
    const overflow = getComputedStyle(el).overflowY;
    return { ...box(el), scrollTop: el.scrollTop, scrollsVertically: overflow !== "visible" && overflow !== "hidden" && el.scrollHeight > el.clientHeight };
  };
  const controls = [...document.querySelectorAll(".top-bar a, .top-bar button, .context-bar button, .context-bar select, .analytics-nav a, .analytics-nav .layout-trigger")]
    .filter((el) => el.getClientRects().length)
    .map((el) => {
      const rect = box(el);
      const owner = box(el.closest(".top-bar, .context-bar, .analytics-nav"));
      return {
        name: (el.getAttribute("aria-label") ?? el.textContent).trim(),
        ...rect,
        inside: rect.top >= owner.top - 0.5 && rect.bottom <= owner.bottom + 0.5,
        hit: el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)),
      };
    });
  return {
    top: bar(".top-bar"),
    context: bar(".context-bar"),
    nav: bar(".analytics-nav"),
    controls,
    pageWidth: document.documentElement.scrollWidth,
    viewport: innerWidth,
    scrollY,
  };
}

function panelState(selector) {
  const panel = document.querySelector(selector);
  const rect = panel.getBoundingClientRect();
  const controls = [...panel.querySelectorAll("button, input, select")].map((el) => {
    const r = el.getBoundingClientRect();
    return {
      name: (el.getAttribute("aria-label") ?? el.textContent ?? "").trim() || el.name,
      width: r.width,
      height: r.height,
      hit: el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)),
    };
  });
  const centre = document.elementFromPoint(rect.left + rect.width / 2, rect.top + Math.min(rect.height, innerHeight - rect.top) / 2);
  return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, viewport: innerWidth, height: innerHeight, controls, centreHit: panel.contains(centre) };
}

function assertShell(state, label, { stuck, touch }) {
  assert.equal(state.pageWidth, state.viewport, label + ": the page scrolls horizontally");
  assert.equal(state.top.top, 0, label + ": top bar leaves the top edge");
  assert.ok(Math.abs(state.context.top - state.top.bottom) <= 0.5, label + ": context bar at " + state.context.top + " is not directly under the top bar ending at " + state.top.bottom);
  if (stuck) assert.ok(Math.abs(state.nav.top - state.context.bottom) <= 1, label + ": section tabs at " + state.nav.top + " are not directly under the chrome ending at " + state.context.bottom);
  else assert.ok(state.nav.top >= state.context.bottom - 0.5, label + ": section tabs at " + state.nav.top + " overlap the chrome ending at " + state.context.bottom);
  for (const key of ["top", "context", "nav"]) {
    assert.equal(state[key].scrollsVertically, false, label + ": " + key + " bar scrolls vertically");
    assert.equal(state[key].scrollTop, 0, label + ": " + key + " bar is scrolled vertically");
  }
  const size = touch ? 48 : 24;
  const broken = state.controls.filter((c) => !c.hit || !c.inside || c.left < 0 || c.right > state.viewport + 0.5 || c.width < size - 0.5 || c.height < size - 0.5);
  assert.deepEqual(broken, [], label + ": controls that are covered, outside their bar or too small");
}

function assertPanel(state, label, size) {
  assert.ok(state.left >= 0 && state.right <= state.viewport + 0.5, label + ": spans " + state.left + "–" + state.right + " of " + state.viewport);
  assert.ok(state.top >= 0 && state.bottom <= state.height + 0.5, label + ": spans " + state.top + "–" + state.bottom + " of height " + state.height);
  assert.equal(state.centreHit, true, label + ": is covered by another layer");
  const broken = state.controls.filter((c) => !c.hit || c.width < size - 0.5 || c.height < size - 0.5);
  assert.deepEqual(broken, [], label + ": controls that cannot be reached at their own centre");
}

async function settle(page) {
  await page.locator(".analytics-nav").waitFor();
  await page.locator("section.chart-frame[data-chart='throughput'] [data-echart] canvas").waitFor();
  await page.waitForFunction(() => {
    const top = document.querySelector(".top-bar").getBoundingClientRect();
    const context = document.querySelector(".context-bar").getBoundingClientRect();
    return Math.abs(parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--chrome-offset")) - top.height - context.height) < 0.5;
  });
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}

async function scrollDown(page) {
  await page.evaluate(() => scrollTo(0, 600));
  await page.waitForFunction(() => scrollY === 600);
  await settle(page);
}

async function point(locator, label) {
  const box = await locator.boundingBox();
  assert.ok(box, label + " has no box");
  const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  assert.equal(await locator.evaluate((el, p) => el.contains(document.elementFromPoint(p.x, p.y)), centre), true, label + " is covered at its centre " + JSON.stringify(centre));
  return centre;
}

async function rawTap(page, locator, label) {
  const centre = await point(locator, label);
  await page.touchscreen.tap(centre.x, centre.y);
}

const hashParams = (page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "");

for (const { name, engine, skip } of engines) {
  test("touch taps reach the time, granularity, compare, refresh and status controls at every phone width before and after scrolling (" + name + ")", { skip }, async (t) => {
    const f = await startDashboard(t, { engine });
    for (const width of phoneWidths) {
      const label = name + " " + width + "px";
      const page = await open(f, "#/analytics", { ...devices["iPhone 13"], viewport: { width, height: 664 }, locale: "ja-JP", timezoneId: "Asia/Tokyo" });
      const shell = async (stage, stuck) => assertShell(await page.evaluate(shellState), label + " " + stage, { stuck, touch: true });
      const trigger = page.locator(".time-trigger");
      const picker = page.locator(".time-picker");
      await settle(page);
      await shell("on load", false);

      await scrollDown(page);
      await shell("after scrolling", true);

      await rawTap(page, trigger, label + " time trigger");
      await picker.waitFor();
      assertPanel(await page.evaluate(panelState, ".time-picker"), label + " time picker", 48);
      assert.equal(await picker.locator(".time-presets button").count(), 6);
      await rawTap(page, picker.getByRole("button", { name: "直近7日", exact: true }), label + " 7 day preset");
      await picker.waitFor({ state: "detached" });
      await page.waitForFunction(() => location.hash.includes("last=10080"));
      await settle(page);
      assert.equal(await trigger.innerText(), "直近7日");
      await shell("after a preset", false);

      await scrollDown(page);

      await rawTap(page, trigger, label + " time trigger");
      await picker.waitFor();
      const from = picker.locator("input[name=from]");
      const to = picker.locator("input[name=to]");
      const end = await to.evaluate((input) => Math.floor(input.valueAsNumber / 3_600_000) * 3_600_000 - 86_400_000);
      const local = (ms) => new Date(ms).toISOString().slice(0, 16);
      await from.fill(local(end - 2 * DAY));
      await to.fill(local(end));
      await rawTap(page, picker.getByRole("button", { name: "指定した期間を適用" }), label + " custom range submit");
      await picker.waitFor({ state: "detached" });
      await page.waitForFunction(() => location.hash.includes("from="));
      const params = hashParams(page);
      assert.equal(Number(params.get("to")) - Number(params.get("from")), 2 * DAY, label + ": custom range " + page.url());
      await settle(page);
      await page.getByRole("button", { name: "現在", exact: true }).waitFor();
      await page.getByLabel("粒度").selectOption("12h");
      await page.getByLabel("比較", { exact: true }).selectOption("P7D");
      await page.waitForFunction(() => location.hash.includes("cmp=P7D") && location.hash.includes("step=12h"));
      await shell("with a custom range and the longest labels", false);
      await scrollDown(page);
      await shell("with a custom range and the longest labels after scrolling", true);

      await rawTap(page, page.locator(".analytics-nav").getByRole("link", { name: "品質", exact: true }), label + " quality tab");
      await page.waitForFunction(() => document.querySelector(".analytics-nav a[aria-current=location]")?.textContent === "品質");
      await page.waitForFunction(() => {
        const nav = document.querySelector(".analytics-nav").getBoundingClientRect();
        const section = document.getElementById("section-quality").getBoundingClientRect();
        return section.top >= nav.bottom - 1 && section.top < innerHeight / 2;
      });
      await shell("after a section tab", true);

      await rawTap(page, page.locator(".status-chip"), label + " status chip");
      await page.getByRole("dialog", { name: "データの状態" }).waitFor();
      assertPanel(await page.evaluate(panelState, ".data-status .popover-panel"), label + " status popover", 48);
      await page.keyboard.press("Escape");

      const reload = page.waitForRequest((request) => request.url().includes("/api/overview"));
      await rawTap(page, page.getByRole("button", { name: "今すぐ更新" }), label + " refresh");
      await reload;
      await page.close();
    }
    assert.deepEqual(f.errors, []);
  });
}

test("the time picker and status popover open over the page at desktop and tablet widths", async (t) => {
  const f = await startDashboard(t);
  for (const width of [1440, 1024, 800, 720]) {
    const label = width + "px";
    const page = await open(f, "#/analytics", { viewport: { width, height: 900 } });
    await settle(page);
    assertShell(await page.evaluate(shellState), label + " on load", { stuck: false, touch: false });
    await scrollDown(page);
    assertShell(await page.evaluate(shellState), label + " after scrolling", { stuck: true, touch: false });

    const trigger = page.locator(".time-trigger");
    const picker = page.locator(".time-picker");
    const centre = await point(trigger, label + " time trigger");
    await page.mouse.click(centre.x, centre.y);
    await picker.waitFor();
    assertPanel(await page.evaluate(panelState, ".time-picker"), label + " time picker", 24);
    const preset = await point(picker.getByRole("button", { name: "直近7日", exact: true }), label + " 7 day preset");
    await page.mouse.click(preset.x, preset.y);
    await picker.waitFor({ state: "detached" });
    await page.waitForFunction(() => location.hash.includes("last=10080"));
    await settle(page);
    assertShell(await page.evaluate(shellState), label + " after a preset", { stuck: false, touch: false });
    await scrollDown(page);

    const chip = await point(page.locator(".status-chip"), label + " status chip");
    await page.mouse.click(chip.x, chip.y);
    await page.getByRole("dialog", { name: "データの状態" }).waitFor();
    assertPanel(await page.evaluate(panelState, ".data-status .popover-panel"), label + " status popover", 24);
    await page.close();
  }
  assert.deepEqual(f.errors, []);
});

for (const { name, engine, skip } of engines) {
  test("320px phone status badges fit and wrap without orphaned characters (" + name + ")", { skip }, async (t) => {
    const f = await startDashboard(t, { engine });
    const page = await open(f, "#/tasks", { ...devices["iPhone 13"], viewport: { width: 320, height: 720 } });
    for (const density of ["standard", "compact"]) {
      if (density === "compact") {
        await page.goto(f.base + "?refresh=0#/settings?chapter=display");
        await page.getByRole("radio", { name: "コンパクト" }).click();
        await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("link", { name: "タスク", exact: true }).click();
      }
      const table = page.locator(".task-table." + density);
      for (const label of ["マージ済み", "マージ待ち", "レビュー待ち", "マージ後 CI 失敗"]) {
        const badge = table.getByText(label, { exact: true }).first();
        const geometry = await badge.evaluate((node) => {
          const text = [...node.childNodes].find((child) => child.nodeType === Node.TEXT_NODE);
          const range = document.createRange();
          const box = node.getBoundingClientRect();
          const cell = node.closest("td").getBoundingClientRect();
          const lines = new Map();
          let contained = box.left >= cell.left - 0.5 && box.right <= cell.right + 0.5;
          for (let i = 0; i < text.length; i++) {
            if (!text.data[i].trim()) continue;
            range.setStart(text, i);
            range.setEnd(text, i + 1);
            const rect = range.getBoundingClientRect();
            lines.set(rect.top, (lines.get(rect.top) ?? 0) + 1);
            contained &&= rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5
              && rect.top >= cell.top - 0.5 && rect.bottom <= cell.bottom + 0.5;
          }
          return { lines: [...lines.values()], contained };
        });
        const context = density + " " + label + " " + JSON.stringify(geometry);
        assert.ok(geometry.contained, context);
        if (label.length === 5) assert.deepEqual(geometry.lines, [5], context);
        else assert.ok(geometry.lines.every((length) => length >= 2), context);
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
      if (density === "compact") {
        const row = table.getByText("マージ済み", { exact: true }).first().locator("xpath=ancestor::tr");
        assert.equal(Math.round((await row.locator(".task-name").boundingBox()).height), 48);
        assert.ok(Math.abs((await row.boundingBox()).height - 48) <= 1);
      }
    }
    assert.deepEqual(f.errors, []);
  });

  test("phone task titles wrap and context selects show their purpose and value (" + name + ")", { skip }, async (t) => {
    const f = await startDashboard(t, { engine });
    const first = f.items.find(({ id }) => id === "task-105");
    first.titleJa = "長いタスクのタイトルを一覧の先頭から読み取れるように表示領域を改善する";
    first.updatedAt = new Date(f.now).toISOString();
    first.pr = 12345;
    for (const width of [320, 390]) {
      for (const colorScheme of ["light", "dark"]) {
        const page = await open(f, "#/tasks", { ...devices["iPhone 13"], viewport: { width, height: 720 }, colorScheme });
        const row = page.locator(".task-table tbody tr").first();
        await row.waitFor();
        assert.equal(await row.getAttribute("data-task-row"), first.id);
        const title = row.locator(".task-title");
        const box = await title.boundingBox();
        assert.ok(box.height >= 38 && box.width >= 90, JSON.stringify(box));
        const rowBox = await row.boundingBox();
        assert.ok(rowBox.y + rowBox.height <= 720, JSON.stringify(rowBox));
        for (const selector of [".task-id-text", ".pr-identity", ".row-status"]) {
          const item = row.locator(selector);
          assert.ok(await item.isVisible(), selector);
          const bounds = await item.boundingBox();
          assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width && bounds.y + bounds.height <= rowBox.y + rowBox.height + 1, selector);
        }
        for (const selector of [".col-elapsed", ".col-total", ".col-updated"]) {
          const item = row.locator(selector);
          await item.scrollIntoViewIfNeeded();
          const bounds = await item.boundingBox();
          assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width && bounds.height === rowBox.height, selector);
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);

        await page.goto(f.base + "?refresh=300#/analytics?step=12h&cmp=P7D");
        await settle(page);
        for (const [label, value] of [["粒度", "12時間"], ["比較", "1週間前"], ["自動更新の間隔", "5分"]]) {
          const select = page.getByRole("combobox", { name: label, exact: true });
          await select.focus();
          const geometry = await select.evaluate((node) => {
            const caption = node.labels[0].querySelector("span");
            const style = getComputedStyle(node);
            const ctx = document.createElement("canvas").getContext("2d");
            ctx.font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].join(" ");
            return {
              caption: caption.textContent,
              visible: caption.getBoundingClientRect().height > 0,
              value: node.selectedOptions[0].textContent,
              fontSize: parseFloat(style.fontSize),
              canvasFontSize: Number(ctx.font.match(/([\d.]+)px/)?.[1]),
              textWidth: ctx.measureText(node.selectedOptions[0].textContent).width,
              available: node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
            };
          });
          assert.equal(geometry.caption, label.replace("の間隔", ""));
          assert.equal(geometry.visible, true);
          assert.equal(geometry.value, value);
          assert.ok(geometry.fontSize >= 16, JSON.stringify(geometry));
          assert.equal(geometry.canvasFontSize, geometry.fontSize, JSON.stringify(geometry));
          assert.ok(geometry.textWidth <= geometry.available + 0.5, JSON.stringify(geometry));
        }
        assertShell(await page.evaluate(shellState), width + " " + colorScheme, { stuck: false, touch: true });
        await page.close();
      }
    }
    assert.deepEqual(f.errors, []);
  });
}
