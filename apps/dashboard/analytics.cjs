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

test("analytics shows five collapsible sections with the full chart set", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics");
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await ready(page);
  for (const name of ["フロー", "品質", "CI と SLO", "比較", "経済性・介入", "防御層と進化", "リポジトリ比較"])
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
  const beforeGuides = (await seriesData(page, "cycle-distribution"))[0].markLine;
  const medianGuide = panel.getByRole("button", { name: /^P50 / });
  await medianGuide.click();
  assert.equal(await medianGuide.getAttribute("aria-pressed"), "false");
  assert.equal(await panel.getByRole("button", { name: /^P75 / }).getAttribute("aria-pressed"), "true");
  assert.deepEqual((await seriesData(page, "cycle-distribution"))[0].markLine, beforeGuides.slice(1));
  await page.reload();
  await ready(page);
  assert.equal(await medianGuide.getAttribute("aria-pressed"), "false");
  await medianGuide.press("Space");
  assert.equal(await medianGuide.getAttribute("aria-pressed"), "true");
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
  const from = f.now - 4 * 3600000;
  const to = f.now;
  const query = 'from=' + from + '&to=' + to + '&step=1h';
  const buckets = Array.from({ length: 4 }, (_, i) => ({
    start: from + i * 3600000, end: from + (i + 1) * 3600000, partial: i === 3,
  }));
  const empty = { n: 0, p50: null, p95: null, failed: 0, values: [null, null, null, null], p95Values: [null, null, null, null], counts: [0, 0, 0, 0] };
  const metrics = {
    test: { n: 3, p50: 1000, p95: 45000, failed: 1, values: [0, null, 1000, null], p95Values: [0, null, 45000, null], counts: [1, 0, 2, 0] },
    gate: empty,
    ci: { n: 2, p50: 125000, p95: 125000, failed: 1, values: [125000, null, null, 125000], p95Values: [125000, null, null, 125000], counts: [1, 0, 0, 1] },
    wait: empty,
  };
  const recent = [
    { kind: "ci", at: to - 1000, status: "fail", durationMs: 125000, runId: 42 },
    { kind: "test", at: to - 2000, status: "fail", durationMs: 45000, mode: "unit" },
  ];
  for (const width of [1440, 390]) {
    const page = await f.browser.newPage({ viewport: { width, height: 900 }, hasTouch: width === 390, isMobile: width === 390 });
    page.setDefaultTimeout(5000);
    const requestedSteps = new Set();
    let timingLoading;
    const at = buckets[1].start + 1000;
    await page.route("**/api/v2/events?*", (route) => route.fulfill({ json: { events: [
      { kind: "ci", at, id: "task-<ci>", pr: 42 },
      { kind: "stop", at, id: "task-stop", reason: "retry-limit-reached" },
      { kind: "policy", at, id: "task-policy", from: "old-hash", to: "new-hash" },
      { kind: "stop", at, id: "task-extra", reason: "other" },
    ] } }));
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
    assert.deepEqual(await readTest(), [0, null, 1000, null]);
    await timing.getByRole("combobox", { name: "推移のパーセンタイル" }).selectOption("p95");
    await page.waitForFunction(() => {
      const series = document.querySelector('[data-chart="execution-timing"] [data-echart]')?.echart?.getOption().series;
      return series?.find(({ name }) => name === "テスト実行")?.data[2] === 45000;
    });
    assert.deepEqual(await readTest(), [0, null, 45000, null]);
    await page.waitForFunction(timingUnderNav);
    const chart = plot(page, "execution-timing");
    const annotations = page.getByLabel("イベント注釈");
    await annotations.check();
    await page.waitForFunction(() => Number(document.querySelector('[data-chart="execution-timing"] [data-marks]')?.dataset.marks) > 0);
    await chart.scrollIntoViewIfNeeded();
    const point = await chart.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const grid = el.echart.getModel().getComponent("grid").coordinateSystem.getRect();
      return { x: rect.left + el.echart.convertToPixel({ xAxisIndex: 0 }, 1), y: rect.top + grid.y + grid.height / 2 };
    });
    if (width === 390) await page.touchscreen.tap(point.x, point.y);
    else await page.mouse.move(point.x, point.y);
    const tip = frame(page, "execution-timing").locator(".chart-tip");
    await tip.getByText(/CI 失敗.*task-<ci>/).waitFor();
    assert.match(await tip.innerText(), /テスト実行\s*—\s*n=0/);
    assert.match(await tip.innerText(), /停止.*task-stop/);
    assert.match(await tip.innerText(), /ポリシー変更.*task-policy/);
    assert.equal((await seriesData(page, "execution-timing")).flatMap(({ markLine }) => markLine).filter((m) => m.xAxis === 1).length, 1);
    const details = frame(page, "execution-timing").getByText("イベント注釈（4 件）");
    await details.click();
    const list = frame(page, "execution-timing").locator("details[open] ul");
    assert.match(await list.innerText(), /task-<ci>.*PR #42/);
    assert.match(await list.innerText(), /task-stop.*retry-limit-reached/);
    assert.match(await list.innerText(), /task-policy.*old-hash → new-hash/);
    assert.match(await list.innerText(), /task-extra.*other/);
    assert.equal(await list.locator("time").first().getAttribute("datetime"), new Date(at).toISOString());
    await annotations.uncheck();
    assert.equal(await details.count(), 0);
    assert.ok((await seriesData(page, "execution-timing")).find(({ name }) => name === "テスト実行").markLine.some(
      (pair) => Array.isArray(pair) && pair[0].coord.join() === "0,0" && pair[1].coord.join() === "2,45000",
    ));
    const plotted = await seriesData(page, "execution-timing");
    assert.deepEqual(plotted.find(({ name }) => name === "CI 実行（未完了）").data, [null, null, null, 125000]);
    assert.ok(plotted.find(({ name }) => name === "CI 実行").markLine.some(
      (pair) => Array.isArray(pair) && pair[0].coord.join() === "0,125000" && pair[1].coord.join() === "3,125000",
    ));
    const toggle = frame(page, "execution-timing").getByRole("button", { name: "テスト実行", exact: true });
    await toggle.click();
    assert.ok(!(await seriesData(page, "execution-timing")).some(({ name }) => name === "テスト実行"));
    await toggle.click();
    assert.deepEqual(await readTest(), [0, null, 45000, null]);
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

for (const screen of ["analytics", "tasks", "overview"]) {
  test(screen + " preserves scroll while a period request is pending", async (t) => {
    const fixture = await startDashboard(t);
    const page = await open(fixture, "#/" + screen + "?last=1440", { viewport: { width: 1000, height: 500 } });
    const loaded = page.locator({ tasks: ".task-name", analytics: "[data-chart=ci-success] canvas", overview: "[data-kpi=ci]" }[screen]);
    await loaded.first().waitFor();
    await page.waitForFunction(() => document.documentElement.scrollHeight - innerHeight > 200);
    const before = await page.evaluate(() => {
      window.scrollTo(0, document.documentElement.scrollHeight - innerHeight - 80);
      return scrollY;
    });
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    const endpoint = screen === "tasks" ? "tasks" : "timings";
    await page.route("**/api/**", async (route) => {
      await pending;
      await route.continue();
    });
    try {
      const triggered = page.waitForRequest((request) =>
        request.url().includes("/api/v2/" + endpoint + "?") && request.url().includes("minutes=10080"));
      const click = async (locator) => {
        const button = await locator.boundingBox();
        await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
      };
      const picker = page.locator(".time-trigger");
      await click(picker);
      assert.equal(await page.evaluate(() => scrollY), before, "opening the picker preserves scroll");
      await click(page.getByRole("button", { name: "直近7日", exact: true }));
      await page.waitForFunction(() => document.activeElement?.matches(".time-trigger"));
      await triggered;
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.match(new URL(page.url()).hash, /last=10080/);
      const after = await page.evaluate(() => scrollY);
      assert.ok(after >= before - 32, `Scroll changed from ${before} to ${after}`);
      if (screen === "tasks") assert.equal(await loaded.count(), 0, "old period tasks are unavailable");
      if (screen === "overview") assert.equal(await loaded.getAttribute("href"), null, "old period KPI is unavailable");
      await page.evaluate(() => window.scrollBy(0, -100));
    } finally {
      release();
    }
    await loaded.first().waitFor();
    await page.waitForFunction(() => document.querySelector("main").getAttribute("aria-busy") === "false");
    const settled = await page.evaluate(() => scrollY);
    assert.ok(Math.abs(settled - (before - 100)) <= 32, `Manual scroll was lost: ${before - 100} to ${settled}`);
  });
}

test("WebKit keeps the analytics viewport when delayed period charts settle", async (t) => {
  const fixture = await startDashboard(t, { engine: "webkit" });
  const page = await open(fixture, "#/analytics?last=1440", {
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
  });
  const ci = frame(page, "ci-success");
  await ci.locator("canvas").first().waitFor();
  await page.waitForLoadState("networkidle");
  const position = () => ci.evaluate((chart) => ({
    scroll: scrollY,
    top: chart.getBoundingClientRect().top,
  }));
  await ci.evaluate((chart) => window.scrollBy(0, chart.getBoundingClientRect().top - 300));
  const before = await position();
  assert.ok(before.scroll > 1000 && Math.abs(before.top - 300) < 2);
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  await page.route("**/api/**", async (route) => {
    await pending;
    await route.continue();
  });
  const tap = async (locator) => {
    const box = await locator.boundingBox();
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  };
  try {
    await tap(page.locator(".time-trigger"));
    await tap(page.getByRole("button", { name: "直近7日", exact: true }));
    await page.waitForURL("**/analytics?last=10080");
    assert.ok(Math.abs((await position()).scroll - before.scroll) <= 10);
  } finally {
    release();
  }
  await ci.locator("canvas").first().waitFor();
  await page.waitForLoadState("networkidle");
  const after = await position();
  assert.ok(Math.abs(after.scroll - before.scroll) <= 10, `Scroll moved from ${before.scroll} to ${after.scroll}`);
  assert.ok(Math.abs(after.top - before.top) <= 10, `CI chart moved from ${before.top} to ${after.top}`);
});

const yBounds = (locator) => locator.evaluate((el) => {
  const axis = el.echart.getModel().getComponent("yAxis", 0).axis;
  return axis.scale.getExtent();
});

async function waitForBounds(page, id, expected) {
  await page.waitForFunction(({ id, expected }) => {
    const axis = document.querySelector(`[data-chart="${id}"] [data-echart]`)?.echart?.getModel()?.getComponent("yAxis", 0)?.axis;
    return axis && JSON.stringify(axis.scale.getExtent()) === JSON.stringify(expected);
  }, { id, expected });
}

test("chart viewport keeps geometry and zoom through refresh and expansion, with scoped preferences", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics");
  await ready(page);
  const panel = frame(page, "throughput");
  const chart = plot(page, "throughput");
  const neighbor = plot(page, "cfd");
  const original = await yBounds(chart);
  const neighborOriginal = await yBounds(neighbor);
  const grip = panel.getByRole("separator", { name: "グラフの高さ" });
  const initialHeight = Number(await grip.getAttribute("aria-valuenow"));
  await grip.scrollIntoViewIfNeeded();
  const gripBox = await grip.boundingBox();
  await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2 + 30, { steps: 5 });
  await page.mouse.up();
  assert.equal(await grip.getAttribute("aria-valuenow"), String(initialHeight + 30));
  await grip.press("ArrowDown");
  assert.equal(await grip.getAttribute("aria-valuenow"), String(initialHeight + 50));

  const axis = panel.locator(".chart-y-gesture");
  await axis.scrollIntoViewIfNeeded();
  const box = await axis.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -120);
  await panel.getByRole("button", { name: "ズーム解除", exact: true }).waitFor();
  const wheeled = await yBounds(chart);
  assert.ok(wheeled[0] > original[0] && wheeled[1] < original[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 - 25, { steps: 5 });
  await page.mouse.up();
  const dragged = await yBounds(chart);
  assert.ok(dragged[1] - dragged[0] < wheeled[1] - wheeled[0]);
  assert.deepEqual(await yBounds(neighbor), neighborOriginal);

  await Promise.all([
    page.waitForResponse((response) => response.url().includes("/api/v2/series?")),
    page.getByRole("button", { name: "今すぐ更新" }).click(),
  ]);
  await waitForBounds(page, "throughput", dragged);

  await panel.getByRole("button", { name: /のメニュー/ }).click();
  await page.getByRole("menuitem", { name: "拡大して表示" }).click();
  const dialog = page.getByRole("dialog", { name: "スループット", exact: true });
  await dialog.locator("canvas").waitFor();
  const expanded = await dialog.boundingBox();
  assert.equal(expanded.height, 900);
  assert.equal(expanded.width, 1440);
  assert.deepEqual(await yBounds(dialog.locator("[data-echart]")), dragged);
  await dialog.locator(".chart-legend").waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(await yBounds(chart), dragged);

  await panel.getByRole("button", { name: "ズーム", exact: true }).click();
  await panel.getByRole("checkbox", { name: "Y軸を自動調整" }).check();
  assert.equal(await panel.getByRole("button", { name: "ズーム解除", exact: true }).count(), 0);
  const fitted = await yBounds(chart);
  await panel.getByRole("button", { name: "Y軸を拡大" }).click();
  assert.notDeepEqual(await yBounds(chart), fitted);
  await page.reload();
  await ready(page);
  assert.equal(await grip.getAttribute("aria-valuenow"), String(initialHeight + 50));
  await panel.getByRole("button", { name: "ズーム", exact: true }).click();
  assert.equal(await panel.getByRole("checkbox", { name: "Y軸を自動調整" }).isChecked(), true);
  assert.equal(await panel.getByRole("button", { name: "ズーム解除", exact: true }).count(), 0);
  assert.deepEqual(await yBounds(chart), fitted);
});

test("chart viewport rectangle changes both axes and resets the period in one click", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics");
  await ready(page);
  const panel = frame(page, "throughput");
  const chart = plot(page, "throughput");
  const initial = await yBounds(chart);
  await panel.getByRole("button", { name: "ズーム", exact: true }).click();
  await panel.getByRole("button", { name: "範囲指定 XY" }).click();
  await chart.scrollIntoViewIfNeeded();
  const box = await chart.boundingBox();
  await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.25);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.65, { steps: 12 });
  await page.mouse.up();
  await page.waitForFunction(() => /from=\d+/.test(location.hash));
  const zoomed = await yBounds(chart);
  assert.ok(zoomed[0] > initial[0] && zoomed[1] < initial[1]);
  await panel.getByRole("button", { name: "ズーム解除", exact: true }).click();
  await page.waitForFunction(() => !/from=\d+/.test(location.hash));
  await waitForBounds(page, "throughput", initial);
});

for (const mode of ["XY", "horizontal", "cross-chart horizontal"]) {
  test(`chart viewport keeps positive counts visible after an automatic step change via ${mode} brush`, async (t) => {
    const f = await startDashboard(t);
    const page = await open(f, "#/analytics");
    await ready(page);
    const panel = frame(page, "throughput");
    const chart = plot(page, "throughput");
    const initial = await yBounds(chart);
    const step = () => chart.evaluate((el) => {
      const [a, b] = el.echart.getOption().xAxis[0].data;
      return b - a;
    });
    const originalStep = await step();
    const crossChart = mode === "cross-chart horizontal";
    const brushChart = crossChart ? "outcomes" : "throughput";
    await panel.getByRole("button", { name: "ズーム", exact: true }).click();
    if (crossChart) {
      const zoomIn = panel.getByRole("button", { name: "Y軸を拡大" });
      for (let i = 0; i < 3; i++) await zoomIn.click();
      assert.ok((await yBounds(chart))[0] > 1);
    } else {
      await panel.getByRole("button", { name: "範囲指定 XY" }).click();
    }
    await page.keyboard.press("Escape");
    const brushPlot = plot(page, brushChart);
    if (crossChart) await brushPlot.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await brushPlot.scrollIntoViewIfNeeded();
    const box = await brushPlot.boundingBox();
    const brush = async (endX) => {
      await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * (crossChart ? 0.5 : 0.3));
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * endX, box.y + box.height * (crossChart ? 0.5 : 0.6), { steps: 10 });
      await page.mouse.up();
    };
    if (mode === "horizontal") {
      await brush(0.3);
      assert.ok((await yBounds(chart))[0] > 1);
      await panel.getByRole("button", { name: "ズーム", exact: true }).click();
      await panel.getByRole("button", { name: "範囲指定 XY" }).click();
      await page.keyboard.press("Escape");
    }
    await brush(crossChart ? 0.43 : 0.6);
    await page.waitForFunction(() => /from=\d+/.test(location.hash));
    await page.waitForFunction((originalStep) => {
      const chart = document.querySelector('[data-chart="throughput"] [data-echart]')?.echart;
      const [a, b] = chart?.getOption().xAxis[0].data ?? [];
      return b - a < originalStep;
    }, originalStep);
    assert.ok(await chart.evaluate((el) => {
      const [min, max] = el.echart.getModel().getComponent("yAxis", 0).axis.scale.getExtent();
      return el.echart.getOption().series[0].data.some((point) => {
        const count = point?.value ?? point;
        return count > 0 && count >= min && count <= max;
      });
    }), "rebucketed positive counts should be visible");
    await panel.getByRole("button", { name: "ズーム解除", exact: true }).click();
    if (crossChart) {
      assert.match(new URL(page.url()).hash, /from=\d+/);
      await frame(page, brushChart).getByRole("button", { name: "ズーム解除", exact: true }).click();
    }
    await page.waitForFunction(() => !/from=\d+/.test(location.hash));
    await waitForBounds(page, "throughput", initial);
  });
}

test("chart viewport supports mobile WebKit pinch mode and log zoom across orientations", async (t) => {
  const f = await startDashboard(t, { engine: "webkit" });
  const page = await open(f, "#/analytics", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await ready(page);
  const panel = frame(page, "cycle-distribution");
  const chart = plot(page, "cycle-distribution");
  await panel.getByLabel("対数軸", { exact: true }).check();
  await panel.getByRole("button", { name: "ズーム", exact: true }).tap();
  const initial = await yBounds(chart);
  const pinch = () => chart.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const send = (type, gap) => {
      const touches = gap ? [1, -1].map((direction, identifier) => ({ identifier, target: el, clientX: rect.left + rect.width / 2 + direction * gap, clientY: rect.top + rect.height / 2 })) : [];
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, { touches: { value: touches }, targetTouches: { value: touches } });
      el.dispatchEvent(event);
    };
    send("touchstart", 20);
    send("touchmove", 46);
    send("touchend", 0);
  });
  await pinch();
  assert.deepEqual(await yBounds(chart), initial);
  await panel.getByRole("button", { name: "ピンチ拡大" }).tap();
  await pinch();
  const zoomed = await yBounds(chart);
  assert.ok(zoomed[1] - zoomed[0] < initial[1] - initial[0]);
  await page.setViewportSize({ width: 844, height: 390 });
  assert.deepEqual(await yBounds(chart), zoomed);
  await panel.getByRole("button", { name: /のメニュー/ }).tap();
  const expand = page.getByRole("menuitem", { name: "拡大して表示" });
  await expand.scrollIntoViewIfNeeded();
  const scroll = await page.evaluate(() => scrollY);
  await expand.tap();
  const dialog = page.getByRole("dialog", { name: "サイクルタイム分布", exact: true });
  await dialog.locator("canvas").waitFor();
  assert.ok((await dialog.locator("canvas").boundingBox()).height > 180);
  assert.deepEqual(await yBounds(dialog.locator("[data-echart]")), zoomed);
  await dialog.locator(".chart-legend").waitFor();
  await dialog.getByRole("button", { name: "閉じる", exact: true }).tap();
  assert.equal(await page.evaluate(() => scrollY), scroll);
  await panel.getByRole("button", { name: "ズーム解除", exact: true }).tap();
  assert.deepEqual(await yBounds(chart), initial);
  await page.reload();
  await ready(page);
  assert.equal(await panel.getByLabel("対数軸", { exact: true }).isChecked(), true);
});

test("chart viewport fits high rates with readable percent ticks and survives empty responses", async (t) => {
  const f = await startDashboard(t);
  const page = await f.browser.newPage();
  let empty = false;
  await page.route("**/api/v2/series?*", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    if (new URL(route.request().url()).searchParams.get("measures")?.includes("firstPass")) {
      const rate = json.series.find((series) => series.measure === "firstPass");
      rate.values = json.buckets.map((_, i) => 125.25 + i % 2 * 0.5);
      if (empty) json.buckets = [];
    }
    await route.fulfill({ response, json });
  });
  await page.goto(f.base + "?refresh=0#/analytics");
  await ready(page);
  const panel = frame(page, "first-pass");
  const chart = plot(page, "first-pass");
  assert.deepEqual(await yBounds(chart), [0, 100]);
  await panel.getByRole("button", { name: "ズーム", exact: true }).click();
  await panel.getByRole("checkbox", { name: "Y軸を自動調整" }).check();
  const fitted = await yBounds(chart);
  assert.ok(fitted[0] < 125.25 && fitted[1] > 125.75);
  const labels = await chart.evaluate((el) => el.echart.getModel().getComponent("yAxis", 0).axis.getViewLabels().map((tick) => tick.formattedLabel));
  assert.ok(labels.every((label) => label.endsWith("%")));
  assert.equal(new Set(labels).size, labels.length);
  await panel.getByRole("button", { name: "Y軸を拡大" }).click();
  const zoomed = await yBounds(chart);
  empty = true;
  await page.getByRole("button", { name: "今すぐ更新" }).click();
  await chart.waitFor({ state: "detached" });
  assert.equal(await panel.getByRole("button", { name: "ズーム", exact: true }).count(), 0);
  empty = false;
  await page.getByRole("button", { name: "今すぐ更新" }).click();
  await waitForBounds(page, "first-pass", zoomed);
});

test("chart viewport handles native Chrome touch pinch only in explicit mode", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await ready(page);
  const panel = frame(page, "throughput");
  const chart = plot(page, "throughput");
  await panel.getByRole("button", { name: "ズーム", exact: true }).tap();
  await panel.getByRole("button", { name: "ピンチ拡大" }).tap();
  const scroll = panel.getByRole("region", { name: /横にスクロール/ });
  await scroll.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const box = await scroll.boundingBox();
  const session = await page.context().newCDPSession(page);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const pinch = (type, distance) => session.send("Input.dispatchTouchEvent", {
    type,
    touchPoints: distance ? [{ x: x - distance, y, id: 1 }, { x: x + distance, y, id: 2 }] : [],
  });
  const before = await yBounds(chart);
  await pinch("touchStart", 20);
  for (let distance = 25; distance <= 65; distance += 5) await pinch("touchMove", distance);
  await pinch("touchEnd");
  const after = await yBounds(chart);
  assert.ok(after[1] - after[0] < before[1] - before[0]);
  assert.equal(await page.evaluate(() => visualViewport.scale), 1);
});

test("chart viewport retains the timing rectangle across a pending period request", async (t) => {
  const f = await startDashboard(t);
  const page = await f.browser.newPage({ viewport: { width: 1440, height: 900 } });
  const stepMs = 300_000;
  const to = Math.floor(f.now / stepMs) * stepMs;
  const from = to - 12 * stepMs;
  const buckets = Array.from({ length: 12 }, (_, i) => ({ start: from + i * stepMs, end: from + (i + 1) * stepMs }));
  const ci = { n: 12, counts: buckets.map(() => 1), values: buckets.map((_, i) => 10_000 + i * 8000), p95Values: [], failed: 0 };
  const empty = { n: 0, counts: [], values: [], p95Values: [], failed: 0 };
  const payload = { buckets, stepMs, metrics: { test: empty, gate: empty, ci, wait: empty }, warnings: [], recent: [] };
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  let held = false;
  await page.route("**/api/v2/timings?*", async (route) => {
    const next = new URL(route.request().url()).searchParams.get("from");
    if (next !== String(from) && !held) {
      held = true;
      await pending;
    }
    await route.fulfill({ json: payload });
  });
  await page.goto(f.base + `?refresh=0#/analytics?section=ci&from=${from}&to=${to}&step=5m`);
  const panel = frame(page, "execution-timing");
  const chart = plot(page, "execution-timing");
  await chart.locator("canvas").waitFor();
  const initial = await yBounds(chart);
  await panel.getByRole("button", { name: "ズーム", exact: true }).click();
  await panel.getByRole("button", { name: "範囲指定 XY" }).click();
  await chart.scrollIntoViewIfNeeded();
  const box = await chart.boundingBox();
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.25);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.7, { steps: 10 });
  await page.mouse.up();
  try {
    await chart.waitFor({ state: "detached" });
  } finally {
    release();
  }
  await chart.locator("canvas").waitFor();
  const zoomed = await yBounds(chart);
  assert.ok(zoomed[0] > initial[0] && zoomed[1] < initial[1]);
  await panel.getByRole("button", { name: "ズーム解除", exact: true }).click();
  await page.waitForFunction((from) => new URLSearchParams(location.hash.split("?")[1]).get("from") === String(from), from);
  await waitForBounds(page, "execution-timing", initial);
});

for (const engine of ["chromium", "webkit"]) {
  test(`timing distributions keep all observations and the chosen metric in ${engine}`, async (t) => {
    const f = await startDashboard(t, { engine });
    const { buildTimings } = await import("./timings.mjs");
    const now = Math.floor(f.now / 3600000) * 3600000;
    const from = now - 3 * 3600000 + 1000;
    const to = now - 1000;
    const samples = Array.from({ length: 14 }, (_, i) => ({
      kind: "test", at: i === 13 ? from + 3600000 - 1000 : from + i * 1000,
      durationMs: i === 0 ? 0 : i === 13 ? 60000 : 7000,
      status: i === 13 ? "fail" : "pass", mode: i === 13 ? "<img src=x>" : "unit",
    }));
    samples.push({ ...samples[0], at: to });
    const mobile = engine === "webkit";
    const page = await f.browser.newPage({ viewport: { width: mobile ? 320 : 1440, height: 900 }, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const optIns = [];
    await page.route("**/api/v2/timings?*", (route) => {
      const params = new URL(route.request().url()).searchParams;
      const includeDistribution = params.get("distribution") === "1";
      optIns.push(includeDistribution);
      return route.fulfill({ json: buildTimings({ samples, warnings: [], from: Number(params.get("from")) || from, to, step: params.get("step") ?? "1h", includeDistribution }) });
    });
    const hash = `#/analytics?section=timing&from=${from}&to=${to}&step=1h`;
    await page.goto(f.base + "?refresh=0" + hash);
    await plot(page, "execution-timing").locator("canvas").waitFor();
    assert.deepEqual(optIns, [false]);
    const modes = page.getByRole("radiogroup", { name: "所要時間の表示形式" });
    const metric = page.getByRole("combobox", { name: "所要時間の指標" });
    await modes.getByRole("radio", { name: "散布図" }).click();
    const scatterId = "execution-timing-scatter";
    await plot(page, scatterId).locator("canvas").waitFor();
    assert.equal(await metric.inputValue(), "test");
    const scatter = await seriesData(page, scatterId);
    assert.deepEqual(scatter.map(({ name, data }) => [name, data.length]), [["成功", 13], ["失敗", 1]]);
    assert.deepEqual(scatter[0].data[0].slice(0, 2), [from, 0]);
    assert.equal(optIns.at(-1), true);
    if (!mobile) {
      const chart = plot(page, scatterId);
      await chart.scrollIntoViewIfNeeded();
      const box = await chart.boundingBox();
      const [x, y] = await chart.evaluate((el) => el.echart.convertToPixel({ seriesIndex: 1 }, el.echart.getOption().series[1].data[0].slice(0, 2)));
      await page.mouse.move(box.x + x, box.y + y);
      const tooltip = frame(page, scatterId).locator(".chart-tip");
      await tooltip.getByText("<img src=x>", { exact: true }).waitFor();
      await tooltip.getByText("1 分 (60,000 ms)", { exact: true }).waitFor();
      assert.equal(await tooltip.locator("img").count(), 0);
    }
    const scatterFrame = frame(page, scatterId);
    const scale = () => plot(page, scatterId).evaluate((el) => el.echart.getModel().getComponent("yAxis").axis.scale.getExtent());
    const before = await scale();
    await scatterFrame.getByRole("button", { name: "ズーム", exact: true }).click();
    await page.getByRole("button", { name: "Y軸を拡大" }).click();
    assert.ok((await scale())[1] < before[1]);
    await scatterFrame.getByRole("button", { name: "ズーム解除" }).click();
    await scatterFrame.getByRole("button", { name: "テスト実行の散布図 のメニュー" }).click();
    await page.getByRole("menuitem", { name: "拡大して表示" }).click();
    await page.getByRole("dialog", { name: "テスト実行の散布図" }).locator("canvas").waitFor();
    await page.getByRole("button", { name: "閉じる", exact: true }).click();
    await modes.getByRole("radio", { name: "ヒートマップ" }).click();
    const heatId = "execution-timing-heatmap";
    await plot(page, heatId).locator("canvas").first().waitFor();
    await frame(page, heatId).getByRole("combobox", { name: "所要時間の区切り" }).selectOption("legacy");
    const heat = await seriesData(page, heatId);
    assert.deepEqual(heat[0].data, [[0, 0, 1], [0, 4, 12], [1, 6, 1]]);
    assert.ok(heat[1].data.some(([x, , n]) => x === 2 && n === 0));
    await frame(page, heatId).getByRole("button", { name: "テスト実行のヒートマップ のメニュー" }).click();
    if (!mobile) {
      const download = page.waitForEvent("download");
      await page.getByRole("menuitem", { name: "CSV を保存" }).click();
      const path = await (await download).path();
      const csv = fs.readFileSync(path, "utf8");
      assert.match(csv, /"計測件数"/);
      assert.match(csv, /,"12"\r\n/);
      assert.match(csv, /,"0"\r\n/);
      await frame(page, heatId).getByRole("button", { name: "テスト実行のヒートマップ のメニュー" }).click();
    }
    await page.getByRole("menuitem", { name: "表で表示" }).click();
    await frame(page, heatId).getByRole("table").getByRole("cell", { name: "12", exact: true }).waitFor();
    await metric.selectOption("wait");
    await frame(page, heatId).getByText("CI 開始待ちの計測はこの期間にありません。").waitFor();
    await page.reload();
    await frame(page, heatId).getByText("CI 開始待ちの計測はこの期間にありません。").waitFor();
    assert.equal(await metric.inputValue(), "wait");
    await metric.selectOption("test");
    await frame(page, heatId).getByRole("table").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (mobile) {
      await modes.getByRole("radio", { name: "散布図" }).click();
      await page.goto(f.base + "?refresh=0" + hash.replace(String(from), String(now - 3 * 86400000)).replace("step=1h", "step=1m"));
      const scroll = frame(page, scatterId).getByRole("region", { name: "テスト実行の散布図を横にスクロール" });
      await scroll.waitFor();
      await scroll.press("Home");
      assert.equal(await scroll.evaluate((el) => el.scrollLeft), 0);
      await scroll.press("End");
      assert.ok(await scroll.evaluate((el) => el.scrollLeft > 1000));
      await modes.getByRole("radio", { name: "ヒートマップ" }).click();
      await frame(page, heatId).getByRole("button", { name: "テスト実行のヒートマップ のメニュー" }).click();
      await page.getByRole("menuitem", { name: "グラフで表示" }).click();
      await plot(page, heatId).locator("canvas").first().waitFor();
      const cells = await seriesData(page, heatId);
      assert.equal(cells.reduce((sum, { data }) => sum + data.length, 0), 4320 * 10);
      assert.equal(cells[0].data.reduce((sum, [, , n]) => sum + n, 0), 14);
    }
    assert.deepEqual(errors, []);
  });
}

for (const engine of ["chromium", "webkit"]) {
  test(`one tap on coincident CI jobs opens only the chooser in ${engine}`, async (t) => {
    const f = await startDashboard(t, { engine });
    const { buildTimings } = await import("./timings.mjs");
    const HOUR = 3600000;
    const to = Math.floor(f.now / HOUR) * HOUR;
    const from = to - 18 * HOUR;
    const page = await f.browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(8000);
    await page.context().route((url) => url.hostname !== "127.0.0.1", (route) => route.request().url().startsWith("https://github.com/")
      ? route.fulfill({ body: "Actions fixture", contentType: "text/plain" }) : route.abort());
    const popups = [];
    page.context().on("page", (popup) => popups.push(popup));
    const samples = [
      { kind: "ubuntu", at: from + 2 * HOUR, durationMs: 600000, waitMs: 1000, status: "pass", runId: 100, jobId: 9000 },
      { kind: "macos", at: from + 9 * HOUR, durationMs: 60000, waitMs: 2000, status: "pass", runId: 115, jobId: 9005 },
      { kind: "ubuntu", at: from + 9 * HOUR, durationMs: 60000, waitMs: 3000, status: "fail", runId: 115, jobId: 9006 },
      { kind: "ubuntu", at: from + 9 * HOUR, durationMs: 60000, waitMs: 4000, status: "error", runId: 116, jobId: 9007 },
    ];
    await page.route("**/api/v2/timings?*", (route) => {
      const params = new URL(route.request().url()).searchParams;
      const os = params.get("jobs") === "os";
      const coverage = os ? { total: 3, fetched: 3, pending: 0, failed: 0, partial: 0,
        missing: { macos: 0, ubuntu: 0 }, preStartCancelled: { macos: 0, ubuntu: 0 }, source: "available", batchSize: 4 } : undefined;
      return route.fulfill({ json: buildTimings({ samples: os ? samples : [], warnings: [], from, to, step: params.get("step"), coverage, canLoad: false,
        includeDistribution: params.get("distribution") === "1" }) });
    });
    await page.goto(f.base + `?refresh=0#/analytics?section=timing&from=${from}&to=${to}&step=1h`);
    await page.getByRole("combobox", { name: "実行時間の集計対象" }).selectOption("os");
    await page.getByRole("radiogroup", { name: "所要時間の表示形式" }).getByRole("radio", { name: "散布図" }).click();
    const id = "execution-timing-jobs-scatter";
    const scatter = plot(page, id);
    await scatter.locator("canvas").waitFor();
    await scatter.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const pointOf = () => scatter.evaluate((el) => {
      const chart = el.echart;
      const [x, y] = chart.convertToPixel({ gridIndex: 0 }, chart.getOption().series.find((series) => series.name === "Ubuntu 失敗").data[0]);
      const scroll = el.closest(".time-plot-scroll");
      if (scroll) scroll.scrollLeft = Math.max(0, x - scroll.clientWidth / 2);
      const box = el.getBoundingClientRect();
      return [box.left + x, box.top + y];
    });
    await pointOf();
    await page.waitForTimeout(300);
    const point = await pointOf();
    await page.touchscreen.tap(...point);
    const chooser = frame(page, id).getByRole("dialog", { name: "計測のリンク" });
    await chooser.waitFor();
    assert.equal(await chooser.getByRole("link").count(), 3);
    await page.waitForTimeout(500);
    assert.deepEqual(popups.map((popup) => popup.url()), []);

    const expected = "https://github.com/fixture/repo/actions/runs/116/job/9007";
    const choice = chooser.getByRole("link", { name: /Job 9007/ });
    const chosen = page.context().waitForEvent("page", { timeout: 7000 });
    await choice.tap();
    const job = await chosen;
    await job.waitForURL(expected);
    assert.equal(await job.evaluate(() => window.opener), null);

    const keyboardChoice = chooser.getByRole("link", { name: /Job 9005/ });
    const keyboardOpened = page.context().waitForEvent("page", { timeout: 7000 });
    await keyboardChoice.press("Enter");
    await (await keyboardOpened).waitForURL("https://github.com/fixture/repo/actions/runs/115/job/9005");
  });
}

for (const [engine, width] of [["chromium", 1440], ["webkit", 320], ["webkit", 390]]) {
  test(`CI check jobs compare OS distributions and report partial coverage in ${engine} at ${width}px`, async (t) => {
    const f = await startDashboard(t, { engine });
    const { buildTimings } = await import("./timings.mjs");
    const to = Math.floor(f.now / 3600000) * 3600000;
    const from = to - 18 * 3600000;
    const mobile = engine === "webkit";
    const page = await f.browser.newPage({ viewport: { width, height: 900 }, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(7000);
    await page.addInitScript(() => {
      window.timingOpens = [];
      const open = window.open;
      window.open = (...args) => {
        window.timingOpens.push(args);
        return open(...args);
      };
    });
    await page.context().route("https://github.com/**", (route) => route.fulfill({ body: "Actions fixture", contentType: "text/plain" }));
    const batches = new Set();
    let osRequests = 0;
    let releaseSecond;
    const secondBatch = new Promise((resolve) => { releaseSecond = resolve; });
    t.after(releaseSecond);
    let availability = "both";
    const durationRange = Array.from({ length: 12 }, (_, index) => ({
      kind: index % 2 ? "macos" : "ubuntu", at: from + 1000,
      durationMs: 130000 + index * 15000, status: "pass",
    }));
    const samples = [
      { kind: "macos", at: from + 1000, durationMs: 0, waitMs: 3000, checkMs: 2000, status: "pass", runId: 50924816383 },
      { kind: "ubuntu", at: from + 2000, durationMs: 7000, waitMs: 7000, checkMs: 4000, checkStatus: "pass", status: "fail", runId: 50924816383, jobId: 157202556348 },
      { kind: "ubuntu", at: from + 3600000, durationMs: 60000, waitMs: 0, status: "pass", runId: 50924816383, jobId: -1 },
      { kind: "macos", at: from + 4000, waitMs: 901000, status: "preStartCancelled", jobId: 123456789051, runId: 12345678942 },
      { kind: "ubuntu", at: from + 4000, waitMs: 901000, status: "error", jobId: 123456789052, runId: 12345678942 },
      { kind: "ubuntu", at: from + 4000, waitMs: 901000, status: "fail", jobId: 123456789053, runId: 12345678942 },
    ];
    await page.route("**/api/v2/timings?*", async (route) => {
      const params = new URL(route.request().url()).searchParams;
      const os = params.get("jobs") === "os";
      if (os) {
        osRequests++;
        if (params.has("batch")) batches.add(params.get("batch"));
      }
      const batchNumber = batches.size;
      if (os && batchNumber === 2) await secondBatch;
      const pending = Math.max(0, 9 - batchNumber * 4);
      const failed = mobile && batchNumber === 2 ? 1 : 0;
      const coverage = os ? { total: 9, fetched: 9 - pending - failed, pending, failed, partial: 0,
        missing: { macos: 0, ubuntu: 0 }, preStartCancelled: { macos: 1, ubuntu: 0 }, source: "available", batchSize: 4 } : undefined;
      return route.fulfill({ json: buildTimings({
        samples: os ? (availability === "duration-range" ? durationRange : samples.filter(({ kind }) => availability === "both" || availability === kind)) : [{ ...samples[0], kind: "ci", waitMs: 10, runId: 50924816383 }], warnings: [],
        from, to, step: params.get("step"), coverage, canLoad: pending > 0,
        includeDistribution: params.get("distribution") === "1",
      }) });
    });
    await page.addInitScript(() => {
      if (!localStorage.getItem("vega.prefs.v1")) {
        localStorage.setItem("vega.prefs.v1", JSON.stringify({ chartDisplay: { executionTimingOs: "ubuntu" } }));
      }
    });
    await page.goto(f.base + `?refresh=0#/analytics?section=timing&from=${from}&to=${to}&step=1h`);
    await plot(page, "execution-timing").locator("canvas").waitFor();
    assert.equal(batches.size, 0);
    const scope = page.getByRole("combobox", { name: "実行時間の集計対象" });
    await scope.selectOption("os");
    const trendId = "execution-timing-jobs";
    await plot(page, trendId).locator("canvas").waitFor();
    await page.getByRole("button", { name: "取得を一時停止" }).click();
    assert.deepEqual((await seriesData(page, trendId)).map(({ name }) => name), ["macOS 実行時間", "Ubuntu 実行時間"]);
    const measure = page.getByRole("combobox", { name: "CI ジョブの時間指標" });
    assert.equal(await measure.inputValue(), "");
    const initialRequests = osRequests;
    await measure.selectOption("Wait");
    await frame(page, trendId).getByRole("heading", { name: "CI ジョブの開始待ちの推移" }).waitFor();
    await page.getByText(/開始前キャンセル macOS 1 件/).waitFor();
    assert.deepEqual((await seriesData(page, trendId)).map(({ name }) => name), ["macOS 開始待ち", "Ubuntu 開始待ち"]);
    assert.equal(osRequests, initialRequests);
    await measure.selectOption("");
    await page.getByText(/4 \/ 9 件取得/).waitFor();
    const load = page.getByRole("button", { name: "残りを取得" });
    const pause = page.getByRole("button", { name: "取得を一時停止" });
    await load.click();
    await pause.waitFor();
    if (!mobile) await pause.click();
    releaseSecond();
    await page.getByText(mobile ? /7 \/ 9 件取得.*取得不可 1 件/ : /8 \/ 9 件取得/).waitFor();
    await load.waitFor();
    assert.equal(batches.size, 2);
    await load.click();
    await page.getByText(/9 \/ 9 件取得/).waitFor();
    assert.equal(batches.size, 3);
    const modes = page.getByRole("radiogroup", { name: "所要時間の表示形式" });
    const os = page.getByRole("combobox", { name: "CI ジョブの OS" });
    await modes.getByRole("radio", { name: "散布図" }).click();
    const scatter = "execution-timing-jobs-scatter";
    await plot(page, scatter).locator("canvas").waitFor();
    assert.equal(await os.count(), 0);
    const scatterData = await seriesData(page, scatter);
    assert.deepEqual(scatterData.flatMap(({ data }) => data.map((point) => point[1])).sort((a, b) => a - b), [0, 7000, 60000]);
    assert.deepEqual(scatterData.map(({ name }) => name), ["macOS 成功", "Ubuntu 成功", "Ubuntu 失敗"]);
    const activatePoint = async (locator, name) => {
      const point = await locator.evaluate((el, name) => {
        const chart = el.echart;
        const [x, y] = chart.convertToPixel({ gridIndex: 0 }, chart.getOption().series.find((series) => series.name === name).data[0]);
        const box = el.getBoundingClientRect();
        return [box.left + x, box.top + y];
      }, name);
      await (mobile ? page.touchscreen.tap(...point) : page.mouse.click(...point));
    };
    const scroll = mobile ? frame(page, scatter).locator(".time-plot-scroll") : plot(page, scatter);
    await scroll.scrollIntoViewIfNeeded();
    if (mobile) await scroll.press("Home");
    const jobUrl = "https://github.com/fixture/repo/actions/runs/50924816383/job/157202556348";
    const opened = page.context().waitForEvent("page", { timeout: 7000 });
    await activatePoint(plot(page, scatter), "Ubuntu 失敗");
    const jobPage = await opened;
    await jobPage.waitForURL(jobUrl);
    assert.equal(await jobPage.evaluate(() => window.opener === null), true);
    await jobPage.close();
    await activatePoint(plot(page, scatter), "macOS 成功");
    await activatePoint(plot(page, scatter), "Ubuntu 成功");
    assert.deepEqual(await page.evaluate(() => window.timingOpens), [[jobUrl, "_blank", "noopener,noreferrer"]]);
    const scatterRequests = osRequests;
    await measure.selectOption("Check");
    await frame(page, scatter).getByRole("heading", { name: "CI ジョブのnpm run checkの散布図" }).waitFor();
    assert.deepEqual((await seriesData(page, scatter)).flatMap(({ data }) => data.map((point) => point[1])), [2000, 4000]);
    assert.equal(osRequests, scatterRequests);
    await measure.selectOption("Wait");
    const scatterPlot = plot(page, scatter);
    await scatterPlot.locator("canvas").waitFor();
    const legends = frame(page, scatter).locator(".timing-legend");
    const cancelled = legends.getByText("macOS 開始前キャンセル", { exact: true });
    const error = legends.getByText("Ubuntu エラー", { exact: true });
    assert.notEqual(await cancelled.locator("i").getAttribute("data-symbol"), await error.locator("i").getAttribute("data-symbol"));
    const macLegend = legends.getByRole("button", { name: "macOS 開始前キャンセル" });
    const ubuntuLegend = legends.getByRole("button", { name: "Ubuntu エラー" });
    if (mobile) await macLegend.tap();
    else await macLegend.press("Space");
    assert.equal(await macLegend.getAttribute("aria-pressed"), "false");
    assert.equal(await ubuntuLegend.getAttribute("aria-pressed"), "true");
    const remainingLegends = legends.getByRole("button", { pressed: true });
    while (await remainingLegends.count()) await remainingLegends.first().click();
    await frame(page, scatter).getByText("すべての系列が非表示です。凡例を選択すると再表示できます。").waitFor();
    assert.equal((await page.evaluate(() => window.timingOpens)).length, 1);
    await page.reload();
    await macLegend.waitFor();
    assert.equal(await macLegend.getAttribute("aria-pressed"), "false");
    assert.equal(await ubuntuLegend.getAttribute("aria-pressed"), "false");
    await plot(page, scatter).waitFor({ state: "hidden" });
    const hiddenLegends = legends.getByRole("button", { pressed: false });
    while (await hiddenLegends.count()) await hiddenLegends.first().click();
    const scatterViewport = mobile ? frame(page, scatter).locator(".time-plot-scroll") : scatterPlot;
    await scatterViewport.scrollIntoViewIfNeeded();
    if (mobile) await scatterViewport.press("Home");
    const [x, y] = await scatterPlot.evaluate((el) => el.echart.convertToPixel({ gridIndex: 0 }, el.echart.getOption()
      .series.find(({ name }) => name === "Ubuntu エラー").data[0]));
    const plotBox = await scatterPlot.boundingBox();
    if (mobile) await page.touchscreen.tap(plotBox.x + x, plotBox.y + y);
    else await page.mouse.move(plotBox.x + x, plotBox.y + y);
    const tooltip = frame(page, scatter).locator(".chart-tip");
    for (const value of ["開始前キャンセル", "エラー", "123456789051", "123456789052", "12345678942"]) {
      await tooltip.getByText(value, { exact: true }).first().waitFor();
    }
    const box = await scatterViewport.boundingBox();
    for (const bounds of await tooltip.evaluateAll((tips) => tips.map((tip) => tip.getBoundingClientRect().toJSON()))) {
      assert.ok(bounds.left >= box.x - 1 && bounds.right <= box.x + box.width + 1 &&
        bounds.top >= Math.max(0, box.y) - 1 && bounds.bottom <= Math.min(900, box.y + box.height) + 1,
      `scatter tooltip at ${width}: ${JSON.stringify(bounds)} within ${JSON.stringify(box)}`);
    }
    assert.equal(await tooltip.count(), 1);
    assert.equal(await tooltip.getByText("12345678942", { exact: true }).count(), 1);
    assert.match(await tooltip.innerText(), /macOS\s*開始前キャンセル[\s\S]*Ubuntu\s*エラー/);
    if (!mobile) await page.mouse.click(plotBox.x + x, plotBox.y + y);
    const choices = frame(page, scatter).getByRole("dialog", { name: "計測のリンク" });
    const overlapIds = [123456789051, 123456789052, 123456789053];
    for (const id of overlapIds) {
      const link = choices.getByRole("link", { name: new RegExp(String(id)) });
      assert.equal(await link.getAttribute("href"), "https://github.com/fixture/repo/actions/runs/12345678942/job/" + id);
      await link.click({ trial: true });
    }
    assert.equal((await page.evaluate(() => window.timingOpens)).length, 0);
    await choices.getByRole("button", { name: "計測のリンクを閉じる" }).click();
    const waitScatterTitle = "CI ジョブの開始待ちの散布図";
    const scatterMenu = frame(page, scatter).getByRole("button", { name: waitScatterTitle + " のメニュー" });
    await scatterMenu.click();
    await page.getByRole("menuitem", { name: "拡大して表示" }).click();
    const expanded = page.getByRole("dialog", { name: waitScatterTitle });
    const expandedPlot = expanded.locator("[data-echart]");
    await expandedPlot.locator("canvas").waitFor();
    if (mobile) await expandedPlot.evaluate((el) => { const scroll = el.closest(".time-plot-scroll"); if (scroll) scroll.scrollLeft = 0; });
    const expandedMac = expanded.getByRole("button", { name: "macOS 開始前キャンセル" });
    await expandedMac.press("Enter");
    if (mobile) await expandedPlot.evaluate((el) => { const scroll = el.closest(".time-plot-scroll"); if (scroll) scroll.scrollLeft = 0; });
    await activatePoint(expandedPlot, "Ubuntu エラー");
    const expandedChoices = expanded.getByRole("dialog", { name: "計測のリンク" });
    await expandedChoices.getByRole("link", { name: /123456789053/ }).click({ trial: true });
    assert.equal(await expandedChoices.getByRole("link", { name: /123456789051/ }).count(), 0);
    await page.keyboard.press("Escape");
    await expandedChoices.waitFor({ state: "hidden" });
    await expanded.getByRole("button", { name: "閉じる", exact: true }).click();
    assert.equal(await macLegend.getAttribute("aria-pressed"), "false");
    await scatterMenu.click();
    await page.getByRole("menuitem", { name: "表で表示" }).click();
    const scatterTable = frame(page, scatter).getByRole("table");
    const jobTableLink = scatterTable.getByRole("link", { name: "Job 157202556348" });
    assert.equal(await jobTableLink.getAttribute("href"), jobUrl);
    const jobRow = scatterTable.getByRole("row").filter({ has: page.getByRole("link", { name: "Job 157202556348" }) });
    assert.equal(await jobRow.getByRole("link", { name: "Run 50924816383" }).getAttribute("href"), jobUrl.split("/job/")[0]);
    assert.equal(await scatterTable.getByRole("link", { name: "Job -1" }).count(), 0);
    if (!mobile) {
      await jobTableLink.focus();
      const keyboardOpened = page.context().waitForEvent("page", { timeout: 7000 });
      await page.keyboard.press("Enter");
      const keyboardPage = await keyboardOpened;
      await keyboardPage.waitForURL(jobUrl);
      await keyboardPage.close();
      await scatterMenu.click();
      const download = page.waitForEvent("download");
      await page.getByRole("menuitem", { name: "CSV を保存" }).click();
      const csv = fs.readFileSync(await (await download).path(), "utf8");
      assert.match(csv, /"50924816383","157202556348"/);
      assert.doesNotMatch(csv, /https:\/\//);
    }
    await scatterMenu.click();
    await page.getByRole("menuitem", { name: "グラフで表示" }).click();
    await measure.selectOption("");
    await modes.getByRole("radio", { name: "ヒートマップ" }).click();
    const heat = "execution-timing-jobs-heatmap";
    await plot(page, heat).locator("canvas").first().waitFor();
    const widths = frame(page, heat).getByRole("combobox", { name: "所要時間の区切り" });
    assert.equal(await widths.inputValue(), "auto");
    await widths.selectOption("legacy");
    const heatData = await seriesData(page, heat);
    assert.deepEqual(heatData[0].data, [[0, 0, 1]]);
    assert.deepEqual(heatData[2].data, [[0, 4, 1], [1, 6, 1]]);
    const heatPlot = plot(page, heat);
    const heatScroll = frame(page, heat).locator(".time-plot-scroll");
    if (mobile) {
      await heatScroll.press("Home");
      await page.waitForFunction(() => document.querySelector('[data-chart="execution-timing-jobs-heatmap"] .time-plot-scale')?.textContent.includes("Ubuntu"));
    }
    assert.deepEqual(await heatPlot.evaluate((el) => {
      const chart = el.echart;
      const { xAxis, yAxis, visualMap } = chart.getOption();
      return {
        sameBuckets: JSON.stringify(xAxis[0].data) === JSON.stringify(xAxis[1].data),
        sameBands: JSON.stringify(yAxis[0].data) === JSON.stringify(yAxis[1].data),
        aligned: [0, xAxis[0].data.length - 1].every((bucket) =>
          chart.convertToPixel({ xAxisIndex: 0 }, bucket) === chart.convertToPixel({ xAxisIndex: 1 }, bucket)),
        sameHeight: Math.abs(chart.getModel().getComponent("grid", 0).coordinateSystem.getRect().height -
          chart.getModel().getComponent("grid", 1).coordinateSystem.getRect().height) < 1,
        sharedScale: visualMap[0].seriesIndex,
      };
    }), { sameBuckets: true, sameBands: true, aligned: true, sameHeight: true, sharedScale: [0, 2] });
    await (mobile ? heatScroll : heatPlot).scrollIntoViewIfNeeded();
    const activateCell = async (band) => {
      const [x, y] = await heatPlot.evaluate((el, band) => el.echart.convertToPixel({ seriesIndex: 2 }, [0, band]), band);
      const box = await heatPlot.boundingBox();
      await (mobile ? page.touchscreen.tap(box.x + x, box.y + y) : page.mouse.click(box.x + x, box.y + y));
    };
    await activateCell(2);
    assert.equal((await page.evaluate(() => window.timingOpens)).length, 0);
    const heatOpened = page.context().waitForEvent("page", { timeout: 7000 });
    await activateCell(4);
    const heatPage = await heatOpened;
    await heatPage.waitForURL(jobUrl);
    await heatPage.close();
    const heatTip = frame(page, heat).locator(".chart-tip");
    await heatTip.getByText("Ubuntu", { exact: true }).waitFor();
    await heatTip.getByText("1 件", { exact: true }).waitFor();
    if (mobile) {
      const scrollBox = await heatScroll.boundingBox();
      const tipBox = await heatTip.boundingBox();
      assert.ok(tipBox.x >= scrollBox.x && tipBox.x + tipBox.width <= scrollBox.x + scrollBox.width);
    }
    const heatRequests = osRequests;
    await measure.selectOption("Wait");
    const waitTitle = "CI ジョブの開始待ちのヒートマップ";
    await frame(page, heat).getByRole("heading", { name: waitTitle }).waitFor();
    const auto = await plot(page, heat).evaluate((el) => {
      const { series, yAxis } = el.echart.getOption();
      return [0, 2].map((index) => series[index].data.map(([, row, count]) => [yAxis[index / 2].data[row], count]).sort());
    });
    assert.deepEqual(auto[0], [["0:03", 1], ["15:01", 1]]);
    assert.deepEqual(auto[1], [["0 ms", 1], ["0:07", 1], ["15:01", 2]]);
    assert.equal(osRequests, heatRequests);
    await widths.selectOption("5000");
    await page.reload();
    await widths.waitFor();
    assert.equal(await widths.inputValue(), "5000");
    await widths.selectOption("legacy");
    assert.deepEqual((await seriesData(page, heat))[0].data, [[0, 3, 1], [0, 8, 1]]);
    await page.reload();
    await frame(page, heat).getByRole("heading", { name: waitTitle }).waitFor();
    assert.equal(await measure.inputValue(), "Wait");
    const heatFrame = frame(page, heat);
    const menu = heatFrame.getByRole("button", { name: waitTitle + " のメニュー" });
    await menu.click();
    if (!mobile) {
      const download = page.waitForEvent("download");
      await page.getByRole("menuitem", { name: "CSV を保存" }).click();
      const csv = fs.readFileSync(await (await download).path(), "utf8");
      assert.match(csv, /"OS","開始","終了","開始待ち帯","計測件数"/);
      assert.match(csv, /"macOS",/);
      assert.match(csv, /"Ubuntu",/);
      await menu.click();
    }
    await page.getByRole("menuitem", { name: "表で表示" }).click();
    const table = heatFrame.getByRole("table");
    await table.getByRole("columnheader", { name: "OS" }).waitFor();
    assert.equal(await table.getByRole("row").count(), 101);
    await menu.click();
    await page.getByRole("menuitem", { name: "グラフで表示" }).click();
    await menu.click();
    await page.getByRole("menuitem", { name: "拡大して表示" }).click();
    await page.getByRole("dialog", { name: waitTitle }).locator("canvas").first().waitFor();
    await page.getByRole("button", { name: "閉じる", exact: true }).click();
    availability = "macos";
    await page.reload();
    await heatFrame.getByRole("img", { name: /Ubuntu · 計測なし/ }).locator("canvas").first().waitFor();
    const missingSeries = await heatFrame.getByRole("img", { name: /Ubuntu · 計測なし/ }).evaluate((el) =>
      el.echart.getOption().series.slice(2).map(({ data }) => data));
    assert.deepEqual(missingSeries, [[], []]);
    assert.match(await heatPlot.getAttribute("aria-label"), /Ubuntu · 計測なし/);
    if (mobile) await heatFrame.locator(".time-plot-scale").getByText("Ubuntu · 計測なし", { exact: true }).waitFor();
    availability = "duration-range";
    await page.reload();
    await measure.selectOption("");
    await widths.selectOption("auto");
    await heatPlot.locator("canvas").first().waitFor();
    const jobBands = await heatPlot.evaluate((el) => {
      const { series, yAxis } = el.echart.getOption();
      return {
        shared: JSON.stringify(yAxis[0].data) === JSON.stringify(yAxis[1].data),
        rows: series.filter((_, index) => index % 2 === 0).flatMap(({ data }) => data.map(([, row, count]) => [row, count])),
      };
    });
    assert.equal(jobBands.shared, true);
    assert.equal(new Set(jobBands.rows.map(([row]) => row)).size, 12);
    assert.ok(jobBands.rows.every(([, count]) => count === 1));
    availability = "empty";
    await measure.selectOption("Wait");
    await page.reload();
    await heatFrame.getByText("開始待ちの計測はこの期間にありません。", { exact: true }).waitFor();
    await scope.selectOption("overall");
    await page.getByText("CI 開始待ち", { exact: true }).first().waitFor();
    await modes.getByRole("radio", { name: "散布図" }).click();
    const overallId = "execution-timing-scatter";
    const overallPlot = plot(page, overallId);
    const metric = page.getByRole("combobox", { name: "所要時間の指標" });
    const runUrl = jobUrl.split("/job/")[0];
    for (const selected of ["ci", "wait"]) {
      await metric.selectOption(selected);
      await overallPlot.locator("canvas").waitFor();
      const overallViewport = mobile ? frame(page, overallId).locator(".time-plot-scroll") : overallPlot;
      await overallViewport.scrollIntoViewIfNeeded();
      if (mobile) await overallViewport.press("Home");
      const runOpened = page.context().waitForEvent("page", { timeout: 7000 });
      await activatePoint(overallPlot, "成功");
      const runPage = await runOpened;
      await runPage.waitForURL(runUrl);
      await runPage.close();
    }
    assert.equal(await os.count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
}

async function openCollection(f, steps, total = 10, refresh = 0) {
  const { buildTimings } = await import("./timings.mjs");
  const to = Math.floor(f.now / 3600000) * 3600000;
  const from = to - 18 * 3600000;
  const page = await f.browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(7000);
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await page.addInitScript(() => {
    window.hiddenForTest = false;
    Object.defineProperty(document, "hidden", { get: () => window.hiddenForTest });
    Object.defineProperty(document, "visibilityState", { get: () => window.hiddenForTest ? "hidden" : "visible" });
  });
  const state = { steps, total };
  const tokens = new Set();
  const sent = [];
  await page.route("**/api/v2/timings?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    const jobs = params.get("jobs") === "os";
    if (jobs && params.has("batch")) {
      sent.push(params.get("batch"));
      tokens.add(params.get("batch"));
    }
    const step = !jobs ? undefined : tokens.size ? state.steps[Math.min(tokens.size, state.steps.length) - 1] : { fetched: 0 };
    if (step === null) return route.fulfill({ status: 500 });
    const coverage = jobs ? { total: state.total, failed: 0, partial: 0, source: "available", batchSize: 4,
      missing: { macos: 0, ubuntu: 0 }, preStartCancelled: { macos: 0, ubuntu: 0 }, ...step } : undefined;
    if (coverage) coverage.pending = coverage.total - coverage.fetched - coverage.failed;
    return route.fulfill({ json: buildTimings({ samples: [], warnings: [], from, to, step: params.get("step"), coverage,
      canLoad: coverage?.pending > 0 || coverage?.failed > 0, includeDistribution: params.get("distribution") === "1" }) });
  });
  await page.goto(f.base + `?refresh=${refresh}#/analytics?section=timing&from=${from}&to=${to}&step=1h`);
  const scope = page.getByRole("combobox", { name: "実行時間の集計対象" });
  await scope.waitFor();
  const settle = () => page.evaluate(() => fetch("/api/v2/meta").then(({ status }) => status));
  return {
    page, state, tokens, sent, scope,
    load: page.getByRole("button", { name: "残りを取得" }),
    pause: page.getByRole("button", { name: "取得を一時停止" }),
    fetched: (count) => page.getByText(`${count} / ${state.total} 件取得`).waitFor(),
    async advance(ms) {
      await settle();
      await page.clock.fastForward(ms);
      await settle();
    },
    setHidden: (hidden) => page.evaluate((value) => {
      window.hiddenForTest = value;
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden),
  };
}

test("CI job details collect automatically in paced batches and resume for new runs", async (t) => {
  const f = await startDashboard(t);
  const { page, state, tokens, scope, pause, fetched, advance } = await openCollection(f, [{ fetched: 4 }, { fetched: 8 }, { fetched: 10 }]);
  await advance(50_000);
  assert.equal(tokens.size, 0);
  await scope.selectOption("os");
  await fetched(4);
  await pause.waitFor();
  await page.getByText(/4 \/ 10 件取得（40%） · 未取得 6 件/).waitFor();
  const progress = page.getByRole("progressbar", { name: "CI ジョブ詳細の取得状況" });
  assert.deepEqual(await progress.evaluate((el) => [el.value, el.max]), [4, 10]);
  await advance(4999);
  assert.equal(tokens.size, 1);
  await advance(1);
  await fetched(8);
  await advance(5000);
  await fetched(10);
  assert.equal(tokens.size, 3);
  assert.ok([...tokens].slice(1).every((token) => /^auto-[\w-]{1,59}$/.test(token)));
  await advance(50_000);
  assert.equal(tokens.size, 3);
  assert.equal(await pause.count(), 0);
  state.total = 12;
  state.steps.push({ fetched: 12 });
  await page.getByRole("button", { name: "今すぐ更新" }).click();
  await fetched(10);
  assert.equal(tokens.size, 3);
  await advance(5000);
  await fetched(12);
  assert.equal(tokens.size, 4);
});

test("CI job collection stays paused across views and stops while hidden or outside the OS scope", async (t) => {
  const f = await startDashboard(t);
  const { page, tokens, sent, scope, load, pause, fetched, advance, setHidden } = await openCollection(f, [{ fetched: 4 }, { fetched: 8 }, { fetched: 12 }], 20);
  await scope.selectOption("os");
  await fetched(4);
  await pause.click();
  for (const name of ["散布図", "ヒートマップ", "推移"]) {
    await page.getByRole("radiogroup", { name: "所要時間の表示形式" }).getByRole("radio", { name }).click();
    await fetched(4);
    await advance(50_000);
  }
  await page.getByRole("combobox", { name: "CI ジョブの時間指標" }).selectOption("Wait");
  await advance(50_000);
  assert.equal(tokens.size, 1);
  assert.equal(sent.length, 1);
  assert.equal(await pause.count(), 0);
  await load.click();
  await fetched(8);
  assert.equal(tokens.size, 2);
  await setHidden(true);
  await advance(50_000);
  assert.equal(tokens.size, 2);
  await setHidden(false);
  await advance(5000);
  await fetched(12);
  assert.equal(tokens.size, 3);
  assert.equal(sent.length, 3);
  await scope.selectOption("overall");
  await advance(50_000);
  assert.equal(tokens.size, 3);
});

test("CI job collection stops on failure until retried but backs off when deferred", async (t) => {
  const f = await startDashboard(t);
  for (const second of [{ fetched: 7, failed: 1 }, { fetched: 4 }, null, { fetched: 4, deferred: true }]) {
    const { page, tokens, scope, load, pause, fetched, advance } = await openCollection(f, [{ fetched: 4 }, second, { fetched: 10 }]);
    await scope.selectOption("os");
    await fetched(4);
    await advance(5000);
    if (second?.deferred) {
      await page.getByText(/ほかの取得を待っています/).waitFor();
      assert.equal(tokens.size, 2);
      await advance(5000);
    } else {
      await page.getByText(/自動取得を停止しました/).waitFor();
      await fetched(second?.fetched ?? 4);
      assert.equal(await pause.count(), 0);
      await advance(50_000);
      assert.equal(tokens.size, 2);
      await load.click();
    }
    await fetched(10);
    assert.equal(tokens.size, 3);
    await page.close();
  }
  for (const start of ["visible", "hidden", "error"]) {
    const steps = [{ fetched: 3, failed: 1 }, { fetched: 7, failed: 1 }, { fetched: 11, failed: 1 }];
    const { page, tokens, scope, load, pause, fetched, advance, setHidden } =
      await openCollection(f, start === "error" ? [null, ...steps] : steps, 12);
    if (start === "hidden") await setHidden(true);
    await scope.selectOption("os");
    if (start === "hidden") {
      await fetched(0);
      await setHidden(false);
      await advance(5000);
    }
    if (start === "error") await page.getByRole("button", { name: "実行時間を再取得" }).click();
    await fetched(3);
    const first = tokens.size;
    await advance(50_000);
    assert.equal(tokens.size, first, start);
    await page.getByText(/自動取得を停止しました/).waitFor();
    await load.click();
    await fetched(7);
    await pause.waitFor();
    await advance(5000);
    await fetched(11);
    assert.equal(tokens.size, first + 2);
    await page.close();
  }
});

test("CI job batches are sent once across view changes and stay stopped after a refresh error", async (t) => {
  const f = await startDashboard(t);
  const { page, state, sent, scope, load, fetched, advance } =
    await openCollection(f, [{ fetched: 4 }, { fetched: 8 }, { fetched: 12 }], 20);
  const read = async (act, status = 200) => {
    const [response] = await Promise.all([page.waitForResponse(/\/api\/v2\/timings\?/), act()]);
    assert.equal(response.status(), status);
    await page.locator("button:enabled", { hasText: "残りを取得" }).waitFor();
  };
  const mode = (options) => page.getByRole("radiogroup", { name: "所要時間の表示形式" }).getByRole("radio", options);
  const show = (name) => read(() => mode({ name }).click());
  const refresh = (status) => read(() => page.getByRole("button", { name: "今すぐ更新" }).click(), status);
  const batchUrl = /\/api\/v2\/timings\?.*batch=/;
  await page.route(batchUrl, () => {}, { times: 1 });
  await Promise.all([page.waitForRequest(batchUrl), scope.selectOption("os")]);
  await show("散布図");
  await fetched(0);
  assert.equal(sent.length, 0);
  await advance(5000);
  await fetched(4);
  await mode({ name: "ヒートマップ" }).click();
  await mode({ name: "ヒートマップ", checked: true }).waitFor();
  for (const name of ["推移", "散布図"]) await show(name);
  await refresh();
  assert.equal(sent.length, 1);
  await advance(5000);
  await fetched(8);
  await refresh();
  assert.equal(sent.length, 2);
  const { steps } = state;
  state.steps = [null];
  await refresh(500);
  await page.getByText(/最新の取得に失敗したため、自動取得を停止しました/).waitFor();
  state.steps = steps;
  await refresh();
  await page.getByText("自動取得を停止しました。ボタンから再試行できます。").waitFor();
  await advance(50_000);
  assert.equal(sent.length, 2);
  await load.click();
  await fetched(12);
  assert.equal(sent.length, 3);
  assert.equal(new Set(sent).size, 3);
});

test("CI job collection never replays a deferred token while paused or hidden", async (t) => {
  const f = await startDashboard(t);
  const passiveRead = async (page, act) => {
    const [request] = await Promise.all([page.waitForRequest(/\/api\/v2\/timings\?/), act()]);
    assert.equal(new URL(request.url()).searchParams.has("batch"), false);
  };
  for (const trigger of ["pause", "hidden"]) {
    const { page, tokens, sent, scope, load, pause, fetched, advance, setHidden } =
      await openCollection(f, [{ fetched: 4, deferred: true }, { fetched: 8 }], 12, 15);
    await scope.selectOption("os");
    await fetched(4);
    await page.getByText(/ほかの取得を待っています/).waitFor();
    assert.equal(sent.length, 1);
    if (trigger === "pause") {
      await pause.click();
      await passiveRead(page, () => page.getByRole("radiogroup", { name: "所要時間の表示形式" }).getByRole("radio", { name: "散布図" }).click());
      await fetched(4);
      await advance(20_000);
      assert.equal(sent.length, 1);
      await load.click();
    } else {
      await setHidden(true);
      await passiveRead(page, () => advance(15_000));
      assert.equal(sent.length, 1);
      await setHidden(false);
      await advance(4999);
      assert.equal(sent.length, 1);
      await advance(1);
    }
    await fetched(8);
    assert.equal(tokens.size, 2);
    await page.close();
  }
  const { page, sent, scope, fetched, advance, setHidden } = await openCollection(f, [{ fetched: 4 }], 12);
  await setHidden(true);
  await passiveRead(page, () => scope.selectOption("os"));
  await fetched(0);
  await advance(50_000);
  assert.equal(sent.length, 0);
  await setHidden(false);
  await advance(5000);
  await fetched(4);
  assert.equal(sent.length, 1);
  const settled = await openCollection(f, [{ fetched: 4 }], 12, 15);
  await settled.scope.selectOption("os");
  await settled.fetched(4);
  await settled.setHidden(true);
  await passiveRead(settled.page, () => settled.advance(15_000));
  assert.equal(settled.sent.length, 1);
  await settled.setHidden(false);
  await settled.advance(1);
  assert.equal(settled.sent.length, 1);
});

for (const [engine, width] of [["chromium", 1440], ["webkit", 320]]) {
  test(`CI check jobs show Windows in separate OS panels in ${engine} at ${width}px`, async (t) => {
    const f = await startDashboard(t, { engine });
    const { buildTimings } = await import("./timings.mjs");
    const to = Math.floor(f.now / 3600000) * 3600000;
    const from = to - 18 * 3600000;
    const mobile = engine === "webkit";
    const page = await f.browser.newPage({ viewport: { width, height: 900 }, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(7000);
    const samples = [["macos", 1000, 5000], ["ubuntu", 1000, 7000], ["windows", 1000, 9000], ["windows", 3601000, 11000]]
      .map(([kind, offset, durationMs], index) => ({ kind, at: from + offset, durationMs, waitMs: 1000, checkMs: 500, status: "pass", runId: 200 + index, jobId: 300 + index }));
    let windowsSamples = true;
    await page.route("**/api/v2/timings?*", (route) => {
      const params = new URL(route.request().url()).searchParams;
      const jobs = params.get("jobs") === "os";
      const coverage = jobs ? { total: 1, fetched: 1, pending: 0, failed: 0, partial: 0, source: "available", batchSize: 4,
        missing: { macos: 0, ubuntu: 0, windows: 1 }, preStartCancelled: { macos: 0, ubuntu: 0, windows: windowsSamples ? 2 : 0 } } : undefined;
      const served = samples.filter(({ kind }) => windowsSamples || kind !== "windows");
      return route.fulfill({ json: buildTimings({ samples: jobs ? served : [], warnings: [], from, to, step: params.get("step"), coverage, canLoad: false,
        includeDistribution: params.get("distribution") === "1" }) });
    });
    await page.goto(f.base + `?refresh=0#/analytics?section=timing&from=${from}&to=${to}&step=1h`);
    await page.getByRole("combobox", { name: "実行時間の集計対象" }).selectOption("os");
    const trend = "execution-timing-jobs";
    await plot(page, trend).locator("canvas").waitFor();
    await page.getByText(/計測なし macOS 0 件 \/ Ubuntu 0 件 \/ Windows 1 件 · 開始前キャンセル Windows 2 件/).waitFor();
    assert.deepEqual(await page.locator(".timing-summary dt").allTextContents(), ["macOS 実行時間", "Ubuntu 実行時間", "Windows 実行時間"]);
    const lines = await seriesData(page, trend);
    assert.deepEqual(lines.map(({ name }) => name), ["macOS 実行時間", "Ubuntu 実行時間", "Windows 実行時間"]);
    assert.deepEqual(lines.map(({ data }) => data.filter((value) => value != null)), [[5000], [7000], [9000, 11000]]);
    const modes = page.getByRole("radiogroup", { name: "所要時間の表示形式" });
    await modes.getByRole("radio", { name: "散布図" }).click();
    const scatter = "execution-timing-jobs-scatter";
    await plot(page, scatter).locator("canvas").waitFor();
    const points = await seriesData(page, scatter);
    assert.deepEqual(points.map(({ name }) => name), ["macOS 成功", "Ubuntu 成功", "Windows 成功"]);
    assert.deepEqual(points.map(({ data }) => data.map((point) => point[1])), [[5000], [7000], [9000, 11000]]);
    await modes.getByRole("radio", { name: "ヒートマップ" }).click();
    const heat = "execution-timing-jobs-heatmap";
    await plot(page, heat).locator("canvas").first().waitFor();
    assert.match(await plot(page, heat).getAttribute("aria-label"), /macOS \/ Ubuntu \/ Windows/);
    if (mobile) await frame(page, heat).locator(".time-plot-scale").getByText("Windows", { exact: true }).waitFor();
    const layout = await plot(page, heat).evaluate((el) => {
      const chart = el.echart;
      const { series, xAxis, visualMap } = chart.getOption();
      const rects = [0, 1, 2].map((index) => chart.getModel().getComponent("grid", index).coordinateSystem.getRect());
      return {
        counts: [0, 2, 4].map((index) => series[index].data.reduce((sum, [, , n]) => sum + n, 0)),
        labels: xAxis.map(({ axisLabel }) => axisLabel.show),
        scale: visualMap[0].seriesIndex,
        separated: rects.slice(1).every((rect, index) => rect.y - rects[index].y - rects[index].height >= 20),
        aligned: rects.every((rect) => Math.abs(rect.x - rects[0].x) < 1 && Math.abs(rect.height - rects[0].height) < 1),
        inside: chart.getHeight() - rects[2].y - rects[2].height >= 20,
      };
    });
    assert.deepEqual(layout, { counts: [1, 1, 2], labels: [false, false, true], scale: [0, 2, 4], separated: true, aligned: true, inside: true });
    windowsSamples = false;
    await page.reload();
    await plot(page, heat).locator("canvas").first().waitFor();
    await page.getByText(/計測なし macOS 0 件 \/ Ubuntu 0 件 \/ Windows 1 件/).waitFor();
    assert.match(await plot(page, heat).getAttribute("aria-label"), /macOS \/ Ubuntu \/ Windows · 計測なし/);
    assert.deepEqual((await seriesData(page, heat)).slice(4).map(({ data }) => data), [[], []]);
    assert.deepEqual(await page.locator(".timing-summary dt").allTextContents(), ["macOS 実行時間", "Ubuntu 実行時間", "Windows 実行時間"]);
    await modes.getByRole("radio", { name: "散布図" }).click();
    await plot(page, scatter).locator("canvas").waitFor();
    await page.locator(".timing-legend").getByText("Windows · 計測なし", { exact: true }).waitFor();
    assert.deepEqual((await seriesData(page, scatter)).map(({ name }) => name), ["macOS 成功", "Ubuntu 成功"]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
}
