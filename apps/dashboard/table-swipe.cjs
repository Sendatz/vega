const test = require("node:test");
const assert = require("node:assert/strict");
const { startDashboard, open } = require("./browser-fixture.cjs");

async function swipe(page, cdp, x, y, dx, dy) {
  if (!cdp) {
    await page.mouse.move(x, y);
    await page.mouse.wheel(-dx, -dy);
    return;
  }
  const send = (type, touchPoints) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
  await send("touchStart", [{ x, y }]);
  for (let step = 1; step <= 10; step++) {
    await send("touchMove", [{ x: x + dx * step / 10, y: y + dy * step / 10 }]);
  }
  await send("touchEnd", []);
}

async function positionTable(table) {
  return table.evaluate((node) => {
    const chrome = Math.max(...[...document.querySelectorAll(".context-bar, .analytics-nav")]
      .map((bar) => bar.getBoundingClientRect().bottom));
    scrollBy(0, node.getBoundingClientRect().top - chrome - 10);
    const rect = node.parentElement.getBoundingClientRect();
    return { x: Math.min(rect.right, innerWidth) - 24, y: rect.top + node.tHead.offsetHeight + 14 };
  });
}

for (const engine of ["chromium", "webkit"]) {
  for (const [width, height, view, compactTheme] of [[320, 720, "compare"], [320, 720, "tasks"], [390, 844, "default"], [430, 844, "default"], [539, 844, "default"], [320, 720, "default"], [844, 390, "tasks"], [844, 390, "reviews"], [430, 844, "default", "light"], [430, 844, "default", "dark"]]) {
    test(engine + " swipes to the last column in " + view + " at " + width + (compactTheme ? " compact " + compactTheme : ""), async (t) => {
      const model = "claude-opus-4-6-extended-thinking";
      const fixture = await startDashboard(t, { engine, models: [model, "gpt-5.4-mini"] });
      const compare = view === "compare";
      const page = await open(fixture, compare ? "#/analytics?section=compare" : compactTheme ? "#/settings?chapter=display" : "#/tasks", {
        viewport: { width, height }, hasTouch: true, isMobile: engine === "chromium", colorScheme: compactTheme ?? (width === 430 ? "dark" : "light"),
      });
      if (compactTheme) {
        await page.getByRole("radio", { name: "コンパクト" }).tap();
        await page.goto(fixture.base + "?refresh=0#/tasks");
        await page.locator(".task-table.compact").waitFor();
      }
      const cdp = engine === "chromium" ? await page.context().newCDPSession(page) : null;
      if (view === "reviews") await page.getByRole("radio", { name: "レビュー試行", exact: true }).tap();
      const table = page.locator(compare ? ".group-table" : ".task-table");
      await table.locator("tbody tr").first().waitFor();

      if (view === "default") {
        assert.deepEqual(await table.getByRole("columnheader").allTextContents(), ["タスク", "状態", "現工程", "総経過", "更新"]);
        assert.equal(await table.evaluate((node) => {
          const edge = node.parentElement.getBoundingClientRect().right;
          const row = node.tBodies[0].rows[0];
          return row.querySelector(".task-title").getBoundingClientRect().right <= edge &&
            [...row.querySelectorAll(".row-status")].every((pill) => pill.getBoundingClientRect().right <= edge);
        }), true);
      } else if (!compare) {
        await page.getByRole("button", { name: "表示列", exact: true }).tap();
        const dialog = page.getByRole("dialog", { name: "表示する列" });
        for (const checkbox of await dialog.getByRole("checkbox").all()) {
          if (!await checkbox.isChecked()) await checkbox.check();
        }
        await page.keyboard.press("Escape");
      } else {
        await table.getByText(model, { exact: true }).waitFor();
      }

      const { x, y } = await positionTable(table);
      assert.equal(await table.evaluate((node, point) => document.elementFromPoint(point.x, point.y)?.closest("tbody")?.closest("table") === node, { x, y }), true);
      const handle = await table.elementHandle();
      const measure = (node) => {
        const wrap = node.parentElement;
        const header = node.tHead.rows[0].lastElementChild.getBoundingClientRect();
        const cell = node.tBodies[0].rows[0].lastElementChild.getBoundingClientRect();
        const overlays = [];
        for (let element = node; element !== document.body; element = element.parentElement) {
          for (const pseudo of ["::before", "::after"]) {
            const style = getComputedStyle(element, pseudo);
            if (style.content !== "none" && style.content !== "normal" &&
                style.backgroundImage.includes("gradient")) {
              overlays.push(element.className + pseudo);
            }
          }
        }
        return {
          overlays,
          left: wrap.scrollLeft,
          max: wrap.scrollWidth - wrap.clientWidth,
          lastVisible: cell.width > 0 && cell.left >= wrap.getBoundingClientRect().left - 1 && Math.max(header.right, cell.right) <= wrap.getBoundingClientRect().right + 1,
          pageOverflow: document.documentElement.scrollWidth - innerWidth,
          pageX: scrollX,
        };
      };
      const before = await table.evaluate(measure);
      assert.ok(before.max > 30);
      assert.equal(before.left, 0);
      assert.equal(before.lastVisible, false);
      assert.deepEqual(before.overlays, [], "no gradient overlay at the start");
      await table.evaluate((node, left) => { node.parentElement.scrollLeft = left; }, Math.floor(before.max / 2));
      const partial = await table.evaluate(measure);
      assert.ok(partial.left > 0 && partial.left < partial.max);
      assert.deepEqual(partial.overlays, [], "no gradient overlay partway through");
      await table.evaluate((node) => { node.parentElement.scrollLeft = 0; });
      assert.equal((await table.evaluate(measure)).left, 0);
      const drag = () => swipe(page, cdp, x, y, -(x - 28), 0);
      await drag();
      await page.waitForFunction((node) => node.parentElement.scrollLeft > 0, handle, { timeout: 2000 });
      for (let i = 0; i < 20; i++) {
        const current = await table.evaluate(measure);
        if (current.max - current.left <= 1) break;
        await drag();
        await page.waitForFunction(({ node, left }) => node.parentElement.scrollLeft > left, { node: handle, left: current.left }, { timeout: 2000 });
      }
      const after = await table.evaluate(measure);
      assert.ok(after.max - after.left <= 1);
      assert.equal(after.lastVisible, true);
      assert.equal(after.pageOverflow, 0);
      assert.equal(after.pageX, 0);
      assert.deepEqual(after.overlays, [], "no gradient overlay at the end");
      assert.equal(await page.locator(".inspector").count(), 0);

      if (!compare) {
        const priorY = await page.evaluate(() => scrollY);
        await swipe(page, cdp, x, y, 0, -65);
        await page.waitForFunction((prior) => scrollY > prior, priorY, { timeout: 2000 });
        await swipe(page, cdp, 38, y, x - 38, 0);
        await page.waitForFunction(({ node, left }) => node.parentElement.scrollLeft < left, { node: handle, left: after.left }, { timeout: 2000 });
        const sort = table.locator("thead button").first();
        await sort.tap();
        assert.match(await sort.locator("..").getAttribute("aria-sort"), /ascending|descending/);
        await table.locator("tbody .task-name").first().tap();
        await page.locator(".inspector").waitFor();
      }
    });
  }
}

test("fitting desktop task headers stay below the toolbar during document scroll", async (t) => {
  const fixture = await startDashboard(t);
  const page = await open(fixture, "#/tasks");
  const table = page.locator(".task-table");
  await table.locator("tbody tr").first().waitFor();
  const headerTop = async () => table.evaluate((node) => node.tHead.rows[0].cells[0].getBoundingClientRect().top);
  const tableTop = await table.evaluate((node) => node.getBoundingClientRect().top);
  await page.evaluate((top) => scrollTo(0, top + 180), tableTop);
  const first = await headerTop();
  await page.evaluate(() => scrollBy(0, 120));
  const second = await headerTop();
  assert.ok(first > 0);
  assert.equal(second, first);
  assert.equal(await table.evaluate((node) => node.parentElement.scrollWidth - node.parentElement.clientWidth), 0);
});
