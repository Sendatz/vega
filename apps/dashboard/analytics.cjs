const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { startDashboard, open } = require("./browser-fixture.cjs");

const frame = (page, id) => page.locator(`section.chart-frame[data-chart="${id}"]`);
const plot = (page, id) => frame(page, id).locator(".chart-body [data-echart]").first();
const chartsDrawn = (min) => [...document.querySelectorAll("section.chart-frame [data-echart]")].filter((el) => el.echart && el.querySelector("canvas")?.width > 0).length >= min;
async function ready(page) {
  await plot(page, "throughput").locator("canvas").waitFor();
  await page.waitForFunction(chartsDrawn, 6);
}
function seriesData(page, id) {
  return plot(page, id).evaluate((el) => el.echart.getOption().series.map((s) => ({ type: s.type, name: s.name, data: s.data, markLine: s.markLine?.data ?? [] })));
}
async function point(page, id, fraction) {
  await plot(page, id).scrollIntoViewIfNeeded();
  const box = await plot(page, id).boundingBox();
  return { x: box.x + 60 + (box.width - 80) * fraction, y: box.y + box.height / 2 };
}
async function brushZoom(page) {
  const a = await point(page, "throughput", 0.25);
  const b = await point(page, "throughput", 0.55);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, a.y, { steps: 4 });
  await page.mouse.move(b.x, b.y, { steps: 4 });
  await frame(page, "throughput").locator(".brush-label").getByText(/を拡大/).waitFor();
  await page.mouse.up();
  await page.waitForFunction(() => /from=\d+/.test(location.hash) && /to=\d+/.test(location.hash));
}
function compareChartInViewport() {
  const chart = document.querySelector("#section-compare .chart-frame");
  if (!chart) return false;
  const box = chart.getBoundingClientRect();
  return box.top < innerHeight && box.bottom > 0;
}

test("analytics shows four collapsible sections with the full chart set", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics");
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await ready(page);
  for (const name of ["フロー", "品質", "CI と SLO", "比較"])
    await page.getByRole("heading", { name, exact: true }).waitFor();
  for (const id of ["throughput", "cycle-distribution", "stage-dwell", "cfd", "first-pass", "outcomes", "stop-reasons", "gate-failures", "ci-success"])
    assert.equal(await frame(page, id).count(), 1, id);
  const dwell = frame(page, "stage-dwell");
  await dwell.locator("canvas").first().waitFor();
  assert.match(await plot(page, "stage-dwell").getAttribute("aria-label"), /レビュー通過 → マージ P50 .+、P90 /);
  assert.deepEqual((await seriesData(page, "stage-dwell")).map((s) => s.name), ["P50（中央値）", "P90"]);
  assert.equal(await plot(page, "stage-dwell").getAttribute("role"), "img");
  assert.match(await dwell.getByRole("status").innerText(), /最も待ち時間が長い工程/);
  const flowToggle = page.getByRole("button", { name: "フロー", exact: true });
  await flowToggle.click();
  assert.equal(await flowToggle.getAttribute("aria-expanded"), "false");
  assert.equal(await frame(page, "throughput").count(), 0);
  await flowToggle.click();
  await frame(page, "throughput").waitFor();
  await page.getByRole("button", { name: "比較", exact: true }).click();
  await frame(page, "group-throughput-model").waitFor();
  assert.deepEqual(errors, []);
});

test("analytics uses sticky underline section tabs, scroll-following selection and lead charts", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics");
  await ready(page);
  assert.equal(await page.locator(".analytics-head .eyebrow").count(), 0);
  assert.equal(await page.locator(".analytics-nav-label").count(), 0);
  const nav = page.locator(".analytics-nav");
  assert.equal(await nav.evaluate((el) => getComputedStyle(el).position), "sticky");
  const flowTab = nav.getByRole("link", { name: "フロー", exact: true });
  assert.equal(await flowTab.getAttribute("aria-current"), "location");
  const tabStyle = await flowTab.evaluate((a) => {
    const own = getComputedStyle(a);
    const underline = getComputedStyle(a, "::after");
    return { radius: own.borderRadius, background: own.backgroundColor, height: underline.height, opacity: underline.opacity };
  });
  assert.equal(tabStyle.radius, "0px");
  assert.equal(tabStyle.background, "rgba(0, 0, 0, 0)");
  assert.equal(tabStyle.height, "2px");
  assert.equal(tabStyle.opacity, "1");

  const width = async (locator) => (await locator.boundingBox()).width;
  const throughputWidth = await width(frame(page, "throughput"));
  const cycleWidth = await width(frame(page, "cycle-distribution"));
  assert.ok(throughputWidth > cycleWidth * 1.5, "flow lead chart is full width");
  const ciWidth = await width(frame(page, "ci-success"));
  const sloWidth = await width(page.locator("[data-slo]"));
  assert.ok(ciWidth > sloWidth * 1.5, "CI lead chart is full width");

  await page.evaluate(() => document.getElementById("section-quality").scrollIntoView({ block: "start" }));
  await page.waitForFunction(() => document.querySelector(".analytics-nav a[aria-current=location]")?.textContent === "品質");
  await page.close();
});

test("crosshair is shared between panels and the tooltip carries the sample count", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics");
  await ready(page);
  const target = await point(page, "throughput", 0.5);
  await page.mouse.move(target.x, target.y);
  await page.mouse.move(target.x + 2, target.y);
  await page.waitForFunction(() => document.querySelectorAll(".sync-crosshair").length >= 3);
  const lines = await page.locator(".sync-crosshair").count();
  assert.ok(lines >= 3, "crosshair in other panels: " + lines);
  const first = await page.locator("#section-quality .sync-crosshair").count();
  assert.ok(first >= 1, "quality panels show the shared crosshair");
  const tip = page.locator(".chart-tip").first();
  await tip.waitFor();
  const firstPass = await point(page, "first-pass", 0.45);
  await page.mouse.move(firstPass.x, firstPass.y);
  await page.mouse.move(firstPass.x + 1, firstPass.y);
  await frame(page, "first-pass").locator(".chart-tip").getByText(/n=\d+/).first().waitFor();
});

test("dragging a brush zooms the whole screen, Zoom Back and double click restore it", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics");
  await ready(page);
  assert.equal(await page.getByRole("button", { name: "ズームを戻す" }).count(), 0);
  await brushZoom(page);
  const zoomed = new URLSearchParams(new URL(page.url()).hash.split("?")[1]);
  const span = Number(zoomed.get("to")) - Number(zoomed.get("from"));
  assert.ok(span > 0 && span < 20 * 3600_000, "zoomed span " + span);
  assert.equal(zoomed.has("last"), false);
  const back = page.getByRole("button", { name: "ズームを戻す" });
  await back.waitFor();
  await back.click();
  await page.waitForFunction(() => !/from=\d+/.test(location.hash));
  await page.getByRole("button", { name: "ズームを戻す" }).waitFor({ state: "detached" });

  const c = await point(page, "throughput", 0.3);
  const d = await point(page, "throughput", 0.6);
  await page.mouse.move(c.x, c.y);
  await page.mouse.down();
  await page.mouse.move(d.x, d.y, { steps: 8 });
  await page.mouse.up();
  await page.waitForFunction(() => /from=\d+/.test(location.hash));
  await page.getByRole("button", { name: "ズームを戻す" }).waitFor();
  await frame(page, "throughput").locator(".brush-label").waitFor({ state: "detached" });
  await page.waitForLoadState("networkidle");
  const center = await point(page, "throughput", 0.5);
  await page.mouse.move(center.x, center.y);
  await page.mouse.dblclick(center.x, center.y);
  await page.waitForFunction(() => !/from=\d+/.test(location.hash), null, { timeout: 3000 }).catch(async (e) => {
    throw new Error("dblclick did not zoom back: " + page.url() + " " + JSON.stringify(await page.evaluate(() => history.state)) + " drag=" + (await frame(page, "throughput").locator(".brush-label").count()));
  });
  await page.getByRole("button", { name: "ズームを戻す" }).waitFor({ state: "detached" });
  const e = await point(page, "throughput", 0.3);
  const g = await point(page, "throughput", 0.6);
  await page.mouse.move(e.x, e.y);
  await page.mouse.down();
  await page.mouse.move(g.x, g.y, { steps: 8 });
  await page.mouse.up();
  await page.waitForFunction(() => /from=\d+/.test(location.hash));
  await page.goBack();
  await page.waitForFunction(() => !/from=\d+/.test(location.hash));
});

test("step and compare selectors reach the series API and compare stays on a separate line", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics");
  await ready(page);
  const automatic = await seriesData(page, "throughput");
  const automaticBars = automatic.find((s) => s.name === "マージ数");
  assert.ok(automaticBars.data.length >= 20 && automaticBars.data.length <= 30, "automatic 24h granularity uses hourly bins: " + automaticBars.data.length);
  assert.ok(Math.max(...automaticBars.data.map((v) => Number(typeof v === "object" ? v?.value : v) || 0)) >= 2, "hourly bins have counts above one");
  assert.equal(automaticBars.markLine.filter((m) => m.yAxis != null).length, 1, "meaningful pace target remains visible");
  const requests = [];
  page.on("request", (r) => requests.push(r.url()));
  await page.getByLabel("粒度").selectOption("1h");
  await page.waitForFunction(() => location.hash.includes("step=1h"));
  await page.waitForFunction(() => document.querySelector("section[data-chart=throughput] [data-echart]")?.echart?.getOption().series[0].data.length > 0);
  await page.getByLabel("比較", { exact: true }).selectOption("previous");
  await page.waitForFunction(() => location.hash.includes("cmp=previous"));
  await page.waitForFunction(() => document.querySelector("section[data-chart=throughput] .chart-legend")?.innerText.includes("比較期間"));
  assert.ok(requests.some((u) => u.includes("/api/v2/series") && u.includes("step=1h")), "step=1h is requested");
  assert.ok(requests.some((u) => u.includes("/api/v2/series") && u.includes("compare=previous")), "compare=previous is requested");
  assert.ok(requests.some((u) => u.includes("tzOffsetMin=")), "tzOffsetMin is sent");
  await plot(page, "throughput").hover();
  await page.waitForFunction(() => document.querySelector("section[data-chart=throughput] [data-echart]")?.echart?.getOption().series.some((s) => s.name === "マージ数（比較）"));
  const series = await seriesData(page, "throughput");
  assert.equal(series.find((s) => s.name === "マージ数").type, "bar");
  assert.equal(series.find((s) => s.name === "マージ数（比較）").type, "line", "compare is drawn as its own line");
});

test("low daily targets do not draw a misleading per-bin target line", async (t) => {
  const f = await startDashboard(t);
  const page = await f.browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8000);
  await page.addInitScript(() => localStorage.setItem("vega.prefs.v1", JSON.stringify({ metrics: { targetPerDay: 24 } })));
  await page.goto(f.base + "?refresh=0#/analytics");
  await ready(page);
  const throughput = (await seriesData(page, "throughput")).find((s) => s.name === "マージ数");
  assert.equal(throughput.markLine.filter((m) => m.yAxis != null).length, 0);
  assert.doesNotMatch(await frame(page, "throughput").innerText(), /目標/);
  await page.close();
});

test("panel menu exports CSV, SVG and PNG and offers table view and definitions", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics");
  await ready(page);
  const panel = frame(page, "throughput");
  async function pick(item) {
    await panel.getByRole("button", { name: "throughput".length ? "スループット のメニュー" : "" }).click();
    return page.getByRole("menuitem", { name: item });
  }
  const [csv] = await Promise.all([page.waitForEvent("download"), (await pick("CSV を保存")).click()]);
  const csvText = fs.readFileSync(await csv.path(), "utf8");
  assert.ok(csvText.startsWith("﻿"));
  assert.match(csvText.split("\r\n")[0], /開始.*マージ数.*マージ数 n/);
  const [svg] = await Promise.all([page.waitForEvent("download"), (await pick("SVG を保存")).click()]);
  const svgText = fs.readFileSync(await svg.path(), "utf8");
  assert.match(svgText, /^<svg[^>]+xmlns/);
  assert.ok(!/var\(--/.test(svgText), "custom properties are resolved in the exported SVG");
  assert.match(svgText, /fill="rgb\(|fill="#/);
  const [png] = await Promise.all([page.waitForEvent("download"), (await pick("PNG を保存（2x）")).click()]);
  const bytes = fs.readFileSync(await png.path());
  assert.equal(bytes.subarray(1, 4).toString(), "PNG");
  const width = bytes.readUInt32BE(16);
  const box = await panel.locator(".chart-body canvas").first().boundingBox();
  assert.ok(Math.abs(width - Math.round(box.width) * 2) <= 2, "PNG is rendered at 2x: " + width + " vs " + box.width);
  await (await pick("表で表示")).click();
  await panel.getByRole("table", { name: "スループットの表" }).waitFor();
  await panel.getByRole("button", { name: "スループット のメニュー" }).click();
  await page.getByRole("menuitem", { name: "グラフで表示" }).click();
  await panel.locator(".chart-body canvas").first().waitFor();
  await (await pick("指標の定義")).click();
  await page.getByRole("dialog", { name: "スループット の定義" }).getByText("区間ごとにマージされたタスク数").waitFor();
  await page.keyboard.press("Escape");
  await (await pick("拡大して表示")).click();
  await page.locator(".chart-dialog").waitFor();
  assert.ok((await page.locator(".chart-dialog canvas").first().boundingBox()).height > 300);
  await page.keyboard.press("Escape");
  await page.locator(".chart-dialog").waitFor({ state: "detached" });
});

test("cycle time scatter opens the task, log axis and heatmap toggles, rolling window and annotations work", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics");
  await ready(page);
  const panel = frame(page, "cycle-distribution");
  const chart = plot(page, "cycle-distribution");
  await chart.locator("canvas").waitFor();
  const axisType = () => chart.evaluate((el) => el.echart.getOption().yAxis[0].type);
  assert.equal(await axisType(), "value");
  const log = panel.getByRole("checkbox", { name: "対数軸" });
  assert.equal(await log.isChecked(), false);
  assert.match(await log.getAttribute("aria-describedby"), /.+/);
  await log.check();
  await page.waitForFunction(() => document.querySelector("section[data-chart=cycle-distribution] [data-echart]").echart.getOption().yAxis[0].type === "log");
  assert.equal(await log.isChecked(), true);
  await log.uncheck();
  await page.waitForFunction(() => document.querySelector("section[data-chart=cycle-distribution] [data-echart]").echart.getOption().yAxis[0].type === "value");
  await chart.scrollIntoViewIfNeeded();
  const dot = await chart.evaluate((el) => {
    const point = el.echart.getOption().series[0].data[0];
    const [x, y] = el.echart.convertToPixel({ seriesIndex: 0 }, point.value);
    const box = el.getBoundingClientRect();
    return { x: box.x + x, y: box.y + y };
  });
  await page.mouse.move(dot.x, dot.y);
  await panel.locator(".chart-tip").getByText("クリックで詳細").waitFor();
  await page.mouse.click(dot.x, dot.y);
  await page.waitForFunction(() => location.hash.includes("task=task-"));
  await page.getByRole("complementary", { name: "タスク詳細" }).waitFor();
  await page.goBack();
  await page.waitForFunction(() => !location.hash.includes("task="));
  await panel.getByRole("radio", { name: "ヒートマップ" }).click();
  await page.waitForFunction(() => document.querySelector("section[data-chart=cycle-distribution] [data-echart]")?.echart?.getOption().series[0].type === "heatmap");
  const heat = await seriesData(page, "cycle-distribution");
  assert.ok(heat[0].data.length > 0 && heat[0].data.every(([, , n]) => n > 0), "counted cells");
  assert.equal(heat[0].data.reduce((sum, [, , n]) => sum + n, 0) > 0, true);
  const requests = [];
  page.on("request", (r) => requests.push(r.url()));
  await frame(page, "throughput").getByLabel("移動窓").selectOption("rolling:1h");
  await page.waitForFunction(() => true);
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(requests.some((u) => u.includes("transform=rolling%3A1h") || u.includes("transform=rolling:1h")));
  const events = [];
  page.on("request", (r) => r.url().includes("/api/v2/events") && events.push(r.url()));
  await frame(page, "ci-success").getByLabel("イベント注釈").check();
  await frame(page, "ci-success").getByRole("status").waitFor();
  assert.match(await frame(page, "ci-success").getByRole("status").innerText(), /注釈/);
  await page.waitForFunction(() => Number(document.querySelector("section[data-chart=ci-success] [data-marks]")?.dataset.marks) >= 2);
  const marks = (await seriesData(page, "ci-success"))[0].markLine.filter((m) => m.xAxis != null);
  assert.ok(marks.length >= 2, "annotation lines drawn: " + marks.length);
});

test("SLO card uses its own fixed window and group-by switcher requests by=", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics?last=60");
  await ready(page);
  const requests = [];
  page.on("request", (r) => requests.push(r.url()));
  const slo = page.locator("[data-slo]");
  assert.equal(await slo.getByText("固定 7 日", { exact: true }).count(), 0);
  assert.match(await slo.innerText(), /直近\s+7\s+日の固定窓/);
  assert.match(await slo.innerText(), /バーンレート/);
  assert.equal(requests.filter((u) => u.includes("/api/v2/slo")).every((u) => !u.includes("minutes=60")), true);
  await page.getByRole("button", { name: "比較", exact: true }).click();
  await frame(page, "group-throughput-model").waitFor();
  await page.getByRole("radio", { name: "種類" }).click();
  await frame(page, "group-throughput-kind").waitFor();
  assert.ok(requests.some((u) => u.includes("/api/v2/series") && u.includes("by=kind")));
  assert.ok(requests.some((u) => u.includes("/api/v2/distribution") && u.includes("by=kind")));
  await page.getByRole("table", { name: "グループ別の比較" }).locator("tbody tr").first().waitFor();
});

test("section links keep zoom undo available after brushing", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics");
  await ready(page);
  await brushZoom(page);
  await page.getByRole("button", { name: "ズームを戻す" }).waitFor();
  await page.getByRole("link", { name: "品質", exact: true }).click();
  await page.waitForFunction(() => location.hash.includes("section=quality"));
  const undo = page.getByRole("button", { name: "ズームを戻す" });
  await undo.waitFor();
  await undo.click();
  await page.waitForFunction(() => !/from=\d+/.test(location.hash));
  const params = new URLSearchParams(new URL(page.url()).hash.split("?")[1]);
  assert.equal(params.get("section"), "quality");
  assert.equal(await page.getByRole("button", { name: "ズームを戻す" }).count(), 0);
});

test("compare section scrolls into view only after its collapsed charts mount", async (t) => {
  const f = await startDashboard(t);
  for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
    const page = await open(f, "#/analytics", { viewport });
    await ready(page);
    const link = page.getByRole("link", { name: "比較", exact: true });
    await link.click();
    await frame(page, "group-throughput-model").waitFor();
    await page.waitForFunction(compareChartInViewport);
    await page.getByRole("button", { name: "比較", exact: true }).click();
    assert.equal(await frame(page, "group-throughput-model").count(), 0);
    await link.click();
    await frame(page, "group-throughput-model").waitFor();
    await page.waitForFunction(compareChartInViewport);
    await page.close();
  }
});

test("CFD follows granularity changes in place and clears an excessive step", async (t) => {
  const to = Date.parse("2026-12-16T08:47:00Z");
  const from = to - 4 * 86_400_000 - 7 * 60_000;
  const f = await startDashboard(t, { now: to });
  const page = await open(f, `#/analytics?from=${from}&to=${to}&step=1h`);
  const cfd = frame(page, "cfd");
  const step = page.getByLabel("粒度", { exact: true });
  const menu = async (name) => {
    await cfd.getByRole("button", { name: "累積フロー図 のメニュー" }).click();
    await cfd.getByRole("menuitem", { name }).click();
  };
  for (const value of ["1h", "6h", "15m", "auto"]) {
    const response = await fetch(f.base + `api/v2/flow?from=${from}&to=${to}&step=${value}`);
    assert.equal(response.status, 200);
    const { buckets } = await response.json();
    const expected = [from, ...buckets.map(({ end }) => end)];
    await step.selectOption(value);
    await plot(page, "cfd").scrollIntoViewIfNeeded();
    await page.waitForFunction((times) => {
      const series = document.querySelector('[data-chart="cfd"] [data-echart]')?.echart?.getOption()?.series;
      return series?.length && series.every((s) => JSON.stringify(s.data.map(([at]) => at)) === JSON.stringify(times));
    }, expected, { timeout: 4000 });
    const lastTooltip = await plot(page, "cfd").evaluate((el, dataIndex) =>
      el.echart.getOption().tooltip[0].formatter([{ dataIndex }]), expected.length - 1);
    await menu("表で表示");
    assert.equal(await cfd.locator("tbody tr").count(), expected.length);
    const lastTime = await cfd.locator("tbody tr").last().locator("td").first().textContent();
    assert.ok(lastTooltip.includes(`<b>${lastTime} 直前</b>`));
    await menu("グラフで表示");
  }
  await step.selectOption("1m");
  await cfd.getByText("この期間と粒度ではフローデータを取得できません。").waitFor();
  assert.equal(await plot(page, "cfd").count(), 0);
  await step.selectOption("6h");
  await plot(page, "cfd").locator("canvas").waitFor();
  await cfd.getByRole("radio", { name: "仕掛かり" }).click();
  await plot(page, "wip").locator("canvas").waitFor();
  await frame(page, "wip").getByRole("radio", { name: "到着と完了" }).click();
  await plot(page, "arrivals-departures").locator("canvas").waitFor();
});

test("chart display choices survive reload and screen navigation on mobile", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics", { viewport: { width: 320, height: 780 }, hasTouch: true, isMobile: true });
  const cycle = frame(page, "cycle-distribution");
  const cfd = frame(page, "cfd");
  const throughput = frame(page, "throughput");
  const menu = throughput.getByRole("button", { name: "スループット のメニュー" });
  const series = throughput.getByRole("button", { name: "マージ数", exact: true });
  const stage = cfd.getByRole("group", { name: "表示する工程" }).getByRole("button").first();
  await ready(page);
  const log = cycle.getByRole("checkbox", { name: "対数軸" });
  await log.focus();
  await page.keyboard.press("Space");
  assert.equal(await log.isChecked(), true);
  assert.ok((await cycle.locator("label.toggle").boundingBox()).height >= 48);
  await cycle.getByRole("radio", { name: "ヒートマップ" }).click();
  await throughput.getByLabel("移動窓").selectOption("rolling:1h");
  await series.click();
  await page.waitForFunction(() => {
    const plot = document.querySelector('[data-chart="throughput"] [data-echart]')?.echart;
    return plot && !plot.getOption().series.some((entry) => entry.name === "マージ数");
  });
  await menu.click();
  await throughput.getByRole("menuitem", { name: "表で表示" }).click();
  await stage.click();
  await cfd.getByRole("radio", { name: "仕掛かり" }).click();
  await frame(page, "ci-success").getByLabel("イベント注釈").check();
  await page.getByRole("link", { name: "比較", exact: true }).click();
  await page.getByRole("radio", { name: "種類" }).click();

  await page.reload();
  await frame(page, "group-throughput-kind").waitFor();
  await frame(page, "wip").waitFor();
  await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("link", { name: "概要" }).click();
  await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("link", { name: "分析" }).click();
  await frame(page, "wip").getByRole("radio", { name: "累積フロー" }).click();
  assert.equal(await stage.getAttribute("aria-pressed"), "false");
  assert.equal(await cycle.getByRole("radio", { name: "ヒートマップ" }).getAttribute("aria-checked"), "true");
  await cycle.getByRole("radio", { name: "散布図" }).click();
  assert.equal(await log.isChecked(), true);
  assert.equal(await throughput.getByLabel("移動窓").inputValue(), "rolling:1h");
  assert.equal(await series.getAttribute("aria-pressed"), "false");
  await throughput.getByRole("table", { name: "スループット" }).waitFor();
  assert.equal(await frame(page, "ci-success").getByLabel("イベント注釈").isChecked(), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
});

test("plain URLs restore shared choices while explicit links and history keep their periods", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics");
  const step = page.getByLabel("粒度", { exact: true });
  const compare = page.getByLabel("比較", { exact: true });
  const period = page.getByRole("group", { name: "集計期間", exact: true });
  const plain = f.base + "#/analytics";
  await ready(page);
  await step.selectOption("3h");
  await compare.selectOption("previous");
  await period.getByRole("button", { name: "直近24時間" }).click();
  await page.getByRole("spinbutton", { name: "期間の長さ" }).fill("14");
  await page.getByLabel("期間の単位").selectOption("60");
  await page.getByRole("button", { name: "直近の期間を適用" }).click();
  await period.getByRole("button", { name: "直近14時間" }).waitFor();

  await page.goto(plain + "?last=60&step=1m&cmp=P7D");
  await period.getByRole("button", { name: "直近1時間" }).waitFor();
  assert.equal(await step.inputValue(), "1m");
  assert.equal(await compare.inputValue(), "P7D");
  await page.goto(f.base + "?refresh=0#/analytics");
  await period.getByRole("button", { name: "直近14時間" }).waitFor();
  assert.equal(await step.inputValue(), "3h");
  assert.equal(await compare.inputValue(), "previous");
  await plot(page, "throughput").locator("canvas").waitFor();
  await brushZoom(page);
  await page.goBack();
  await period.getByRole("button", { name: "直近14時間" }).waitFor();
  await page.goForward();
  await page.getByRole("button", { name: "ズームを戻す" }).waitFor();
  await page.goto(f.base + "?refresh=0#/overview");
  await period.getByRole("button", { name: "直近14時間" }).waitFor();

  await step.selectOption("auto");
  await compare.selectOption("none");
  await period.getByRole("button", { name: "直近14時間" }).click();
  await page.getByRole("dialog", { name: "集計期間" }).getByRole("button", { name: "直近24時間" }).click();
  await page.goto(f.base + "?refresh=0#/analytics");
  await period.getByRole("button", { name: "直近24時間" }).waitFor();
  assert.equal(await step.inputValue(), "auto");
  assert.equal(await compare.inputValue(), "none");
});

test("the Settings default applies until a granularity is explicitly selected", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/settings?chapter=metrics");
  const setting = page.getByRole("combobox", { name: "既定の粒度" });
  const step = page.getByRole("combobox", { name: "粒度" });
  const link = (name) => page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("link", { name });
  const changeDefault = async (value) => {
    await page.getByText("変更はすぐに反映され、サーバーにも保存されます。").waitFor();
    const saved = page.waitForResponse((r) => r.url().endsWith("/api/v2/repo-settings") && r.request().method() === "POST");
    await setting.selectOption(value);
    assert.equal((await saved).ok(), true);
  };
  await changeDefault("6h");
  await link("分析").click();
  assert.equal(await step.inputValue(), "6h");
  assert.equal(new URL(page.url()).hash, "#/analytics");
  await page.goto(f.base + "#/settings?chapter=metrics");
  await changeDefault("3h");
  await link("分析").click();
  assert.equal(await step.inputValue(), "3h");
  await step.selectOption("auto");
  await page.goto(f.base + "?refresh=0#/overview");
  assert.equal(await step.inputValue(), "auto");
});

test("drawer keeps keyboard focus and both translations after generation", async (t) => {
  let sends = 0;
  const f = await startDashboard(t, { ai: {
    settings: async () => ({ provider: "apple", model: "apple-intelligence", translation: "manual", summary: "manual" }),
    generate: async () => {
      if (++sends === 1) throw new Error("offline");
      return { text: "AI の本文です。" };
    },
  } });
  const title = "Read the entire task title, including this last phrase. ".repeat(8).trim();
  const titleJa = "タスクの内容を最後まで確認するための長い日本語タイトル。".repeat(8);
  const original = "Long original body. ".repeat(160);
  Object.assign(f.items.find(({ id }) => id === "task-4"), {
    title, titleJa, contract: original, descriptionJa: "保存した本文です。",
  });
  for (const width of [320, 390]) {
    const page = await open(f, "#/tasks", { viewport: { width, height: width === 320 ? 568 : 664 }, hasTouch: true });
    const row = page.locator('button[data-task-id="task-4"]:visible');
    await row.press("Enter");
    const drawer = page.getByRole("dialog", { name: titleJa, exact: true });
    const full = drawer.getByRole("button", { name: "タイトル全文", exact: true });
    const body = drawer.locator(".inspector-body");
    const before = await body.boundingBox();
    await full.press("Enter");
    assert.equal(await drawer.getByRole("dialog", { name: "タイトル全文" }).locator("p").textContent(), titleJa);
    assert.deepEqual(await body.boundingBox(), before);
    await page.keyboard.press("Escape");
    assert.equal(await full.evaluate((el) => el === document.activeElement), true);
    const source = drawer.locator("details.original-title");
    await source.locator("summary").press("Enter");
    assert.equal(await source.locator("p").textContent(), title);
    assert.deepEqual(await body.boundingBox(), before);
    await source.locator("summary").press("Escape");
    await drawer.getByRole("radio", { name: "内容" }).click();
    const translation = drawer.locator(".task-body");
    const summary = drawer.getByRole("button", { name: "わかりやすく要約" });
    assert.ok((await summary.boundingBox()).y < (await translation.boundingBox()).y);
    if (width === 320) {
      await translation.getByRole("button", { name: "AI で訳し直す" }).press("Enter");
      await translation.getByRole("alert").getByText(/接続先とモデル/).waitFor();
      await translation.getByRole("button", { name: "再試行" }).press("Enter");
      const completed = translation.getByRole("button", { name: "翻訳済み" });
      await completed.waitFor();
      assert.equal(await completed.evaluate((el) => el === document.activeElement), true);
      await page.keyboard.press("Tab");
      assert.equal(await drawer.evaluate((el) => el.contains(document.activeElement)), true);
      const group = translation.getByRole("radiogroup", { name: "本文の言語" });
      for (const [name, expected] of [["保存済みの訳文", "保存した本文です。"], ["原文", original], ["訳文", "AI の本文です。"]]) {
        await group.getByRole("radio", { name, exact: true }).click();
        assert.equal(await translation.locator(":scope > .markdown-copy").textContent(), expected);
      }
    }
    await drawer.getByRole("button", { name: "タスク詳細を閉じる" }).press("Enter");
    await page.waitForFunction(() => document.activeElement?.dataset.taskId === "task-4");
    await page.close();
  }
  assert.equal(sends, 2);
});

test("drawer reloads settings after a conflict without sending generation in off mode", async (t) => {
  let mode = "manual";
  let generates = 0;
  let requests = 0;
  const f = await startDashboard(t, { ai: {
    settings: async () => ({ provider: "apple", model: "apple-intelligence", translation: mode, summary: "off" }),
    generate: async () => { generates++; return { text: "unexpected" }; },
  } });
  const page = await open(f, "#/tasks?task=task-4&pane=content");
  page.on("request", (request) => { if (request.url().endsWith("/api/generate")) requests++; });
  const copy = page.locator(".task-body");
  const translate = copy.getByRole("button", { name: "AI で訳し直す" });
  await translate.waitFor();
  mode = "off";
  await translate.click();
  await copy.getByRole("alert").getByText(/設定が変更されました/).waitFor();
  assert.equal(await copy.getByRole("button", { name: "再試行" }).count(), 0);
  await Promise.all([
    page.waitForEvent("domcontentloaded"),
    copy.getByRole("button", { name: "再読み込み" }).click(),
  ]);
  await copy.getByRole("radio", { name: "訳文" }).waitFor();
  assert.equal(await translate.count(), 0);
  assert.equal(requests, 1);
  assert.equal(generates, 0);
});

test("drawer offers one send for the current review comment", async (t) => {
  const sent = [];
  const f = await startDashboard(t, { engine: "webkit", ai: {
    settings: async () => ({ provider: "apple", model: "apple-intelligence", translation: "auto", summary: "off" }),
    generate: async ({ body }) => { sent.push(body); return { text: "AI のレビュー訳文" }; },
  } });
  const page = await f.browser.newPage({ viewport: { width: 390, height: 664 }, hasTouch: true });
  await page.route("**/api/v2/tasks/task-4?*", async (route) => {
    const response = await route.fetch();
    const detail = await response.json();
    detail.history.push({
      at: f.now, cause: "verdict", to: "in-progress",
      noteOriginal: "Current review comment", noteJa: "保存済みのレビュー訳文",
    });
    await route.fulfill({ response, json: detail });
  });
  await page.goto(f.base + "?refresh=0#/tasks");
  await page.locator('button[data-task-id="task-4"]:visible').tap();
  const drawer = page.locator(".inspector");
  const translate = drawer.getByRole("button", { name: "AI で訳し直す" });
  await translate.waitFor();
  assert.equal(await translate.count(), 1);
  assert.deepEqual(sent, []);
  await translate.tap();
  await drawer.getByText("AI のレビュー訳文", { exact: true }).waitFor();
  assert.deepEqual(sent, ["Current review comment"]);
  assert.equal(await translate.count(), 0);
  await drawer.getByRole("button", { name: "タスク詳細を閉じる" }).tap();
  await page.waitForFunction(() => document.activeElement?.dataset.taskId === "task-4");
});

async function touchDrag(session, x, y, dx, dy) {
  const send = (type, touchPoints) => session.send("Input.dispatchTouchEvent", { type, touchPoints });
  await send("touchStart", [{ x, y }]);
  for (let i = 1; i <= 12; i++) {
    await send("touchMove", [{ x: x + dx * i / 12, y: y + dy * i / 12 }]);
  }
  await send("touchEnd", []);
}

async function settledScroll(page, horizontal) {
  return page.evaluate((el) => new Promise((resolve) => {
    const position = () => el ? el.scrollLeft : scrollY;
    let last = position();
    let since = performance.now();
    function sample(now) {
      if (last !== position()) {
        last = position();
        since = now;
      }
      if (now - since >= 120) resolve(last);
      else requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
  }), horizontal ? await horizontal.elementHandle() : null);
}

async function timeLabels(chart, viewport = chart) {
  return chart.evaluate((el, viewport) => {
    const origin = el.getBoundingClientRect();
    const window = viewport.getBoundingClientRect();
    return [...new Set(el.echart.getZr().storage.getDisplayList().map((item) => item.parent ?? item))]
      .filter((label) => !label.ignore && !label.invisible && /^(?:\d+\/\d+|\d{2}:\d{2}$)/.test(label.style?.text))
      .map((label) => {
        const rect = label.getBoundingRect().clone();
        rect.applyTransform(label.transform);
        return {
          text: label.style.text,
          left: origin.left + rect.x,
          right: origin.left + rect.x + rect.width,
          clipped: rect.x < 0 || rect.x + rect.width > origin.width,
        };
      })
      .filter(({ left, right }) => right > window.left && left < window.right)
      .sort((a, b) => a.left - b.left);
  }, await viewport.elementHandle());
}

async function assertHourlyLabels(chart, scroll) {
  const labels = await timeLabels(chart, scroll);
  assert.ok(labels.length >= 2, JSON.stringify(labels));
  for (const [i, label] of labels.entries()) {
    assert.match(label.text, /^\d+\/\d+\s+\d{2}:\d{2}$/);
    assert.equal(label.clipped, false, JSON.stringify(label));
    if (i) assert.ok(labels[i - 1].right <= label.left, JSON.stringify(labels));
  }
  assert.equal(new Set(labels.map(({ text }) => text)).size, labels.length);
}

test("mobile time plots scroll within the selected period across orientations", async (t) => {
  const f = await startDashboard(t);
  const to = f.now;
  const from = to - 4 * 86_400_000;
  const page = await open(f, `#/analytics?section=flow&from=${from}&to=${to}&step=1h`, {
    viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3,
  });
  const session = await page.context().newCDPSession(page);
  const range = () => page.evaluate(() => {
    const query = new URLSearchParams(location.hash.split("?")[1]);
    return ["from", "to", "step"].map((key) => query.get(key));
  });
  const expected = [String(from), String(to), "1h"];
  for (const viewport of [{ width: 320, height: 740 }, { width: 390, height: 844 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    for (const id of ["cfd", "throughput"]) {
      const chart = plot(page, id);
      await chart.locator("canvas").waitFor();
      const scroll = frame(page, id).getByRole("region", { name: /横にスクロール/ });
      await scroll.waitFor();
      await page.waitForFunction((id) => {
        const el = document.querySelector(`[data-chart="${id}"] .time-plot-scroll`);
        return Number(el.dataset.plotWidth) === el.clientWidth;
      }, id);
      await scroll.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await scroll.focus({ preventScroll: true });
      await page.keyboard.press("Home");
      assert.equal(await scroll.evaluate((el) => el.scrollLeft), 0);
      await assertHourlyLabels(chart, scroll);
      await page.keyboard.press("End");
      const right = await scroll.evaluate((el) => el.scrollLeft);
      assert.equal(right, await scroll.evaluate((el) => el.scrollWidth - el.clientWidth));
      assert.ok(right > 50);
      await assertHourlyLabels(chart, scroll);
      const box = await scroll.boundingBox();
      const y = Math.min(viewport.height - 50, box.y + box.height / 2);
      assert.deepEqual(await range(), expected);
      const before = await settledScroll(page);
      await touchDrag(session, box.x + 25, y, 140, 0);
      await page.waitForFunction(({ id, right }) => {
        const el = document.querySelector(`[data-chart="${id}"] [role="region"]`);
        return el.scrollLeft < right - 30;
      }, { id, right });
      assert.equal(await settledScroll(page), before, id + " horizontal drag at " + viewport.width);
      await touchDrag(session, box.x + 55, y, 0, -95);
      await page.waitForFunction((before) => scrollY > before + 25, before);
      assert.deepEqual(await range(), expected);
      assert.equal(await frame(page, id).locator(".brush-label").count(), 0);
      await settledScroll(page);
    }
  }
  const cfd = frame(page, "cfd").getByRole("region", { name: /横にスクロール/ });
  await cfd.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const box = await cfd.boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.touchscreen.tap(x, y);
  await frame(page, "cfd").locator(".chart-tip").waitFor({ state: "visible" });
  const pinch = (type, distance) => session.send("Input.dispatchTouchEvent", {
    type,
    touchPoints: distance ? [{ x: x - distance, y, id: 1 }, { x: x + distance, y, id: 2 }] : [],
  });
  await pinch("touchStart", 25);
  for (let distance = 30; distance <= 95; distance += 5) await pinch("touchMove", distance);
  await pinch("touchEnd");
  await page.waitForFunction(() => visualViewport.scale > 1.1);
  assert.deepEqual(await range(), expected);
  await session.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 });
  await page.getByLabel("粒度", { exact: true }).selectOption("1d");
  await frame(page, "cfd").getByRole("region", { name: /横にスクロール/ }).waitFor({ state: "detached" });
});

test("mobile analytics fits the page throughout a granularity change", async (t) => {
  const f = await startDashboard(t);
  const width = 390;
  const page = await open(f, "#/analytics?last=10080&step=1h", {
    viewport: { width, height: 710 }, isMobile: true, hasTouch: true,
  });
  const throughput = frame(page, "throughput");
  await page.waitForFunction(() =>
    document.querySelector('[data-chart="throughput"] .time-plot-scroll canvas')?.clientWidth >= 2048);
  await page.evaluate(() => {
    const root = document.documentElement;
    window.peakAnalyticsWidth = root.scrollWidth;
    new MutationObserver(() => {
      window.peakAnalyticsWidth = Math.max(window.peakAnalyticsWidth, root.scrollWidth);
    }).observe(document.querySelector("main"), { attributes: true, childList: true, subtree: true });
  });

  await page.getByLabel("粒度", { exact: true }).selectOption("12h");
  await throughput.getByRole("region", { name: /横にスクロール/ }).waitFor({ state: "detached" });
  await page.waitForFunction((width) => {
    const canvas = document.querySelector('[data-chart="throughput"] canvas');
    return canvas && canvas.clientWidth > 0 && canvas.clientWidth <= width;
  }, width);
  assert.equal(await page.evaluate(() => window.peakAnalyticsWidth), width);
});

test("time plot labels follow the timezone and keep compact formats for other ranges", async (t) => {
  const f = await startDashboard(t);
  const to = Math.floor(f.now / 3_600_000) * 3_600_000;
  const page = await open(f, "#/settings?chapter=display", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await page.getByRole("radio", { name: "UTC" }).click();
  const day = 86_400_000;
  const start = to - 4 * day;
  const firstDate = new Date(start);
  const date = (value) => (value.getUTCMonth() + 1) + "/" + value.getUTCDate();
  const clock = (value) => value.toISOString().slice(11, 16);

  for (const { from, step, label } of [
    { from: start, step: "1h", label: /^\d+\/\d+\s+\d{2}:\d{2}$/ },
    { from: to - 6 * 3_600_000, step: "1h", label: /^\d{2}:\d{2}$/ },
    { from: start, step: "1d", label: /^\d+\/\d+$/ },
    { from: to - 28 * day, step: "1w", label: /^\d+\/\d+$/ },
  ]) {
    await page.goto(f.base + `?refresh=0#/analytics?section=flow&from=${from}&to=${to}&step=${step}`);
    for (const id of ["cfd", "throughput"]) {
      const chart = plot(page, id);
      await chart.locator("canvas").waitFor();
      const scroll = frame(page, id).getByRole("region", { name: /横にスクロール/ });
      if (from === start && step === "1h") {
        await scroll.focus();
        await page.keyboard.press("Home");
        const labels = await timeLabels(chart, scroll);
        assert.equal(labels[0]?.text.replace(/\s+/, " "), date(firstDate) + " " + clock(firstDate));
      } else {
        const labels = await timeLabels(chart);
        assert.ok(labels.length >= 2, JSON.stringify(labels));
        for (const tick of labels) assert.match(tick.text, label);
      }
    }
  }
});

test("panned mobile time plots keep scale and edge readings visible", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, `#/analytics?section=flow&from=${f.now - 4 * 86_400_000}&to=${f.now}&step=1h`, {
    viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3,
  });
  const session = await page.context().newCDPSession(page);
  for (const viewport of [{ width: 320, height: 740 }, { width: 390, height: 844 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(viewport);
    for (const id of ["cfd", "throughput"]) {
      const scroll = frame(page, id).getByRole("region", { name: /横にスクロール/ });
      await scroll.evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().bottom - innerHeight + 8));
      await page.waitForFunction((id) => {
        const el = document.querySelector(`[data-chart="${id}"] .time-plot-scroll`);
        return el.scrollLeft > 0 && el.scrollLeft === el.scrollWidth - el.clientWidth;
      }, id);
      const box = await scroll.boundingBox();
      const y = Math.min(viewport.height - 50, box.y + box.height / 2);
      await touchDrag(session, box.x + 25, y, Math.min(box.width - 70, 360), 0);
      await page.waitForFunction((id) => {
        const el = document.querySelector(`[data-chart="${id}"] .time-plot-scroll`);
        return el.scrollLeft < el.scrollWidth - el.clientWidth - 120;
      }, id);
      await settledScroll(page, scroll);
      await page.touchscreen.tap(box.x + box.width - 58, y);
      const tip = frame(page, id).locator(".chart-tip");
      await tip.waitFor({ state: "visible" });
      const bounds = await tip.boundingBox();
      assert.ok(bounds.x >= box.x - 1 && bounds.x + bounds.width <= box.x + box.width + 1, `${id} tooltip at ${viewport.width}: ${JSON.stringify(bounds)} within ${JSON.stringify(box)}`);
      assert.ok(bounds.y >= Math.max(0, box.y) - 1 &&
        bounds.y + bounds.height <= Math.min(viewport.height, box.y + box.height) + 1, `${id} vertical tooltip at ${viewport.width}: ${JSON.stringify(bounds)} within ${JSON.stringify(box)}`);
      const labels = frame(page, id).locator(".time-plot-scale span");
      assert.ok(await labels.count() >= 2);
      const ticks = await labels.evaluateAll((nodes) => {
        const plot = nodes[0].closest(".time-plot-window").querySelector("[data-echart]");
        const top = plot.getBoundingClientRect().top;
        return nodes.map((node) => {
          const bounds = node.getBoundingClientRect();
          const value = plot.echart.convertFromPixel({ yAxisIndex: 0 }, bounds.top + bounds.height / 2 - top);
          return { label: node.textContent, value, left: bounds.left, right: bounds.right };
        });
      });
      assert.equal(new Set(ticks.map((tick) => tick.label)).size, ticks.length);
      for (const tick of ticks) {
        assert.ok(tick.left >= box.x && tick.right <= box.x + box.width);
        assert.ok(Math.abs(Number(tick.label) - tick.value) < 0.05);
      }
    }
  }
});

test("eight comparison groups share canvas, legend and tooltip cues", async (t) => {
  const f = await startDashboard(t);
  for (const [i, item] of f.items.entries()) item.model = "group-" + (i % 8);
  const page = await f.browser.newPage({ colorScheme: "dark" });
  let merges;
  await page.route("**/api/v2/series?**", async (route) => {
    if (new URL(route.request().url()).searchParams.get("by") !== "model") return route.continue();
    const response = await route.fetch();
    const data = await response.json();
    merges = Object.fromEntries(data.series.filter((s) => s.measure === "throughput").map((s) => [s.by, s.values]));
    const cycle = data.series.find((s) => s.measure === "cycle.p50" && s.by === "group-7");
    cycle.by = "group-0-cycle";
    data.series.push({ ...cycle, measure: "firstPass", by: "group-0-unused" });
    data.series.reverse();
    await route.fulfill({ response, json: data });
  });
  await page.route("**/api/v2/distribution?**", async (route) => {
    if (new URL(route.request().url()).searchParams.get("by") !== "model") return route.continue();
    const response = await route.fetch();
    const data = await response.json();
    data.groups.reverse();
    data.groups.push({ ...data.groups[0], by: "table-only" });
    await route.fulfill({ response, json: data });
  });
  await page.goto(f.base + "?refresh=0#/analytics?section=compare&last=10080&step=1h");
  const id = "group-throughput-model";
  const chart = frame(page, id);
  const toggles = chart.locator(".legend-toggle");
  await toggles.last().waitFor();
  assert.equal(await toggles.count(), 8);

  await page.addStyleTag({ content: `
    .series-line-cue line[stroke^="rgb"] { stroke: #252525 !important; }
    .series-line-cue g[fill^="rgb"] { fill: #252525 !important; }
    .group-table [style*="background: rgb"] { background-color: #252525 !important; }
  ` });

  async function check(expectedCount) {
    const cues = await chart.evaluate((el) => {
      const plot = el.querySelector("[data-echart]").echart;
      const lines = plot.getOption().series.filter((s) => !s.name.endsWith("（未完了）"));
      const value = (point) => typeof point === "object" ? point?.value : point;
      const index = lines[0].data.findIndex((point) => value(point) > 0);
      plot.dispatchAction({ type: "showTip", seriesIndex: 0, dataIndex: index });
      return lines.map((line) => {
        const toggle = [...el.querySelectorAll(".legend-toggle")].find((b) => b.textContent === line.name);
        const svg = toggle.querySelector("svg");
        return {
          name: line.name,
          color: line.lineStyle.color,
          dash: Array.isArray(line.lineStyle.type) ? line.lineStyle.type.join(" ") : null,
          symbol: line.symbol,
          width: svg.getBoundingClientRect().width,
          stroke: getComputedStyle(svg.querySelector("line")).stroke,
          fill: getComputedStyle(svg.querySelector("g")).fill,
          sample: svg.innerHTML,
          index,
          value: value(line.data[index]),
          hasMarker: line.data.some((point) => point?.value > 0 && point.symbolSize > 0),
        };
      });
    });
    assert.equal(cues.length, expectedCount);
    assert.equal(new Set(cues.map((cue) => cue.color)).size, expectedCount);
    assert.equal(new Set(cues.map((cue) => cue.symbol + "/" + cue.dash)).size, expectedCount);
    const rows = chart.locator(".chart-tip > div");
    await rows.first().waitFor();
    assert.equal(await rows.count(), expectedCount);
    for (const [i, cue] of cues.entries()) {
      const row = rows.nth(i);
      assert.ok(cue.width >= 28);
      assert.ok(cue.hasMarker, cue.name);
      assert.equal(cue.stroke, cue.color);
      assert.equal(cue.fill, cue.color);
      assert.equal(await row.locator("svg").innerHTML(), cue.sample);
      assert.equal(await row.locator("line").evaluate((line) => getComputedStyle(line).stroke), cue.color);
      assert.equal(await row.locator("svg g").evaluate((marker) => getComputedStyle(marker).fill), cue.color);
      assert.equal(await row.locator("line").getAttribute("stroke-dasharray"), cue.dash);
      assert.equal(cue.value, merges[cue.name][cue.index]);
      assert.equal(await row.locator("span").textContent(), cue.value + " 件");
      assert.equal(await row.locator("small").count(), 0);
      assert.equal(await row.evaluate((el) => el.classList.contains("has-merges")), cue.value > 0);
    }
    return Object.fromEntries(cues.map(({ name, color, sample }) => [name, { color, sample }]));
  }

  const dark = await check(8);
  const cycle = frame(page, "group-cycle-model");
  await cycle.locator(".legend-toggle").last().waitFor();
  const cycleColors = await cycle.locator("[data-echart]").evaluate((el) => Object.fromEntries(
    el.echart.getOption().series.filter((s) => !s.name.endsWith("（未完了）")).map((s) => [s.name, s.lineStyle.color]),
  ));
  assert.equal(new Set(Object.values(cycleColors)).size, 8);
  for (const name of Object.keys(cycleColors).filter((key) => dark[key])) {
    assert.equal(cycleColors[name], dark[name].color);
  }
  const table = frame(page, "group-table-model").locator(".group-table tbody tr");
  await table.last().waitFor();
  async function checkTable(cues) {
    const tableColors = await table.evaluateAll((rows) => Object.fromEntries(rows.map((row) => [
      row.cells[0].textContent,
      [...row.querySelectorAll(".dot, .hbar b")].map((cue) => getComputedStyle(cue).backgroundColor),
    ])));
    for (const [name, cue] of Object.entries(cues)) assert.deepEqual(tableColors[name], [cue.color, cue.color]);
    assert.ok(tableColors["table-only"][1] !== "rgba(0, 0, 0, 0)");
  }
  await checkTable(dark);
  await toggles.first().click();
  await page.waitForFunction(() => document.querySelector('[data-chart="group-throughput-model"] [data-echart]').echart.getOption().series.filter((s) => !s.name.endsWith("（未完了）")).length === 7);
  const visible = await check(7);
  for (const name of Object.keys(visible)) assert.deepEqual(visible[name], dark[name]);
  await toggles.first().click();
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForFunction((darkColor) => {
    const lines = document.querySelector('[data-chart="group-throughput-model"] [data-echart]').echart.getOption().series;
    return lines[0].lineStyle.color !== darkColor && lines.filter((s) => !s.name.endsWith("（未完了）")).length === 8;
  }, Object.values(dark)[0].color);
  const light = await check(8);
  await checkTable(light);
  for (const name of Object.keys(light)) assert.notEqual(light[name].color, dark[name].color);
});

test("timings share the selected range and distinguish zero, gaps and failed runs on desktop and mobile", async (t) => {
  const f = await startDashboard(t);
  const from = f.now - 3 * 3600000;
  const to = f.now;
  const query = 'from=' + from + '&to=' + to + '&step=1h';
  const buckets = Array.from({ length: 3 }, (_, i) => ({
    start: from + i * 3600000, end: from + (i + 1) * 3600000, partial: false,
  }));
  const empty = { n: 0, p50: null, p95: null, failed: 0, values: [null, null, null], p95Values: [null, null, null], counts: [0, 0, 0] };
  const metrics = {
    test: { n: 3, p50: 1000, p95: 45000, failed: 1, values: [0, null, 1000], p95Values: [0, null, 45000], counts: [1, 0, 2] },
    gate: empty,
    ci: { n: 1, p50: 125000, p95: 125000, failed: 1, values: [null, null, 125000], p95Values: [null, null, 125000], counts: [0, 0, 1] },
    wait: empty,
  };
  const recent = [
    { kind: "ci", at: to - 1000, status: "fail", durationMs: 125000, runId: 42 },
    { kind: "test", at: to - 2000, status: "fail", durationMs: 45000, mode: "unit" },
  ];
  for (const width of [1440, 390]) {
    const page = await f.browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(5000);
    const requestedSteps = new Set();
    let timingLoading;
    await page.route("**/api/v2/timings?*", (route) => {
      const params = new URL(route.request().url()).searchParams;
      const step = params.get("step");
      assert.equal(params.get("from"), String(from));
      assert.equal(params.get("to"), String(to));
      assert.ok(params.has("tzOffsetMin"));
      requestedSteps.add(step);
      if (step === "6h") {
        const metric = { ...empty, values: [null], p95Values: [null], counts: [0] };
        return route.fulfill({ json: {
          stepMs: 21600000, buckets: [{ start: from, end: to, partial: true }],
          metrics: { test: metric, gate: metric, ci: metric, wait: metric }, recent: [], warnings: [],
        } });
      }
      if (step === "15m") return route.fulfill({ status: 500 });
      assert.equal(step, "1h");
      const response = { json: { stepMs: 3600000, buckets, metrics, recent, warnings: [] } };
      return timingLoading ? timingLoading.then(() => route.fulfill(response)) : route.fulfill(response);
    });
    await page.goto(f.base + "?refresh=0#/overview?" + query);
    const link = page.getByRole("link", { name: "CI と SLO の所要時間を見る" });
    await link.waitFor();
    await page.getByRole("region", { name: "実行時間" }).getByText("45 秒", { exact: true }).waitFor();
    const timingHref = await link.getAttribute("href");
    await link.click();
    const timing = page.getByRole("region", { name: "実行時間" });
    const timingUnderNav = () => {
      const heading = document.querySelector(".analytics .execution-timing h3");
      const nav = document.querySelector(".analytics-nav");
      if (!heading || !nav) return false;
      const gap = heading.getBoundingClientRect().top - nav.getBoundingClientRect().bottom;
      return gap >= 0 && gap < 100;
    };
    await page.waitForFunction(timingUnderNav);
    await timing.getByText("失敗 1 件", { exact: true }).first().waitFor();
    await timing.getByText("計測なし", { exact: true }).first().waitFor();
    await plot(page, "execution-timing").locator("canvas").waitFor();
    const readTest = async () => (await seriesData(page, "execution-timing")).find((series) => series.name === "テスト実行").data.map((point) => point ?? null);
    assert.deepEqual(await readTest(), [0, null, 1000]);
    await timing.getByRole("combobox", { name: "推移のパーセンタイル" }).selectOption("p95");
    await page.waitForFunction(() => {
      const series = document.querySelector('[data-chart="execution-timing"] [data-echart]')?.echart?.getOption().series;
      return series?.find(({ name }) => name === "テスト実行")?.data[2] === 45000;
    });
    assert.deepEqual(await readTest(), [0, null, 45000]);
    await page.waitForFunction(timingUnderNav);
    await timing.getByText("集計の定義").click();
    await timing.getByText(/ワークフロー作成から開始まで/).waitFor();
    await timing.getByText("集計の定義").click();
    await timing.getByText("最近の実行結果").click();
    await timing.getByText(/種類ごとに最新10件/).waitFor();
    assert.equal(await timing.getByRole("link", { name: "#42" }).getAttribute("href"), "https://github.com/fixture/repo/actions/runs/42");
    await timing.getByRole("combobox", { name: "実行結果の表示順" }).selectOption("failed");
    await timing.getByText("unit", { exact: true }).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.goBack();
    await link.waitFor();
    await link.click();
    await page.waitForFunction(timingUnderNav);
    assert.equal(await timing.getByRole("combobox", { name: "推移のパーセンタイル" }).inputValue(), "p95");
    await page.getByRole("navigation", { name: "分析セクション" }).getByRole("link", { name: "CI と SLO" }).click();
    await page.waitForFunction(() => {
      const section = document.querySelector("#section-ci");
      const gap = section.getBoundingClientRect().top - document.querySelector(".analytics-nav").getBoundingClientRect().bottom;
      return gap >= 0 && gap < 100;
    });
    await page.getByLabel("粒度", { exact: true }).selectOption("6h");
    await timing.getByText("計測なし", { exact: true }).nth(3).waitFor();
    assert.equal(await plot(page, "execution-timing").count(), 0);
    await page.getByLabel("粒度", { exact: true }).selectOption("15m");
    await timing.getByRole("status").filter({ hasText: "実行時間を取得できませんでした。" }).waitFor();
    assert.equal(await timing.getByText("計測なし", { exact: true }).count(), 0);
    assert.deepEqual([...requestedSteps], ["1h", "6h", "15m"]);
    let releaseTiming;
    timingLoading = new Promise((resolve) => { releaseTiming = resolve; });
    await page.goto("about:blank");
    await page.goto(f.base + "?refresh=0" + timingHref);
    await timing.getByRole("status").filter({ hasText: "読み込み中" }).waitFor();
    await page.waitForFunction(timingUnderNav);
    releaseTiming();
    await timing.getByText("失敗 1 件", { exact: true }).first().waitFor();
    await page.waitForFunction(timingUnderNav);
    await page.close();
  }
});
