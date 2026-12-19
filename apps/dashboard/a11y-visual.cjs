const test = require("node:test");
const assert = require("node:assert/strict");
const { startDashboard, open } = require("./browser-fixture.cjs");

const screens = ["#/overview", "#/analytics", "#/tasks", "#/tasks?task=task-3", "#/settings", "#/settings?chapter=metrics"];
const schemes = ["light", "dark"];

function pageColors() {
  const parse = (value) => {
    let match = /^rgba?\(([^)]+)\)$/.exec(value);
    if (match) {
      const parts = match[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return [parts[0], parts[1], parts[2], parts[3] ?? 1];
    }
    match = /^color\(srgb ([^)]+)\)$/.exec(value);
    if (match) {
      const parts = match[1].split(/[\s/]+/).filter(Boolean).map(Number);
      return [parts[0] * 255, parts[1] * 255, parts[2] * 255, parts[3] ?? 1];
    }
    return null;
  };
  const over = (top, bottom) => {
    const a = top[3];
    return [0, 1, 2].map((i) => top[i] * a + bottom[i] * (1 - a)).concat(1);
  };
  const background = (start) => {
    const layers = [];
    for (let node = start; node && node.nodeType === 1; node = node.parentElement) {
      const color = parse(getComputedStyle(node).backgroundColor);
      if (color && color[3] > 0) {
        layers.push(color);
        if (color[3] >= 1) break;
      }
    }
    let result = layers.length && layers.at(-1)[3] >= 1 ? layers.pop() : [255, 255, 255, 1];
    for (const layer of layers.reverse()) result = over(layer, result);
    return result;
  };
  const opacity = (start) => {
    let value = 1;
    for (let node = start; node && node.nodeType === 1; node = node.parentElement) value *= Number(getComputedStyle(node).opacity);
    return value;
  };
  const luminance = (c) => {
    const [r, g, b] = c.slice(0, 3).map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const visible = (el) => {
    if (!el.getClientRects().length) return false;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden") return false;
    return !el.closest(".sr-only");
  };
  return { parse, over, background, opacity, ratio, visible };
}

function textContrast() {
  const { parse, over, background, opacity, ratio, visible } = eval("(" + window.__colors + ")")();
  const failures = [];
  const seen = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const check = (el, text, color) => {
    if (seen.has(el) || !visible(el)) return;
    if (el.closest(":disabled, [aria-disabled='true'], option")) return;
    seen.add(el);
    const style = getComputedStyle(el);
    const fg = parse(color);
    if (!fg) return;
    const bg = background(el);
    const shown = over([fg[0], fg[1], fg[2], fg[3] * opacity(el)], bg);
    const size = parseFloat(style.fontSize);
    const bold = Number(style.fontWeight) >= 700;
    const need = size >= 24 || (bold && size >= 18.66) ? 3 : 4.5;
    const value = ratio(shown, bg);
    if (value < need) failures.push({ text: text.trim().slice(0, 40), ratio: Number(value.toFixed(2)), need, color, bg: bg.map(Math.round).join(","), className: String(el.className?.baseVal ?? el.className) });
  };
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent.trim()) continue;
    const el = node.parentElement;
    if (!el) continue;
    const svgText = el.closest("text");
    if (svgText) check(svgText, node.textContent, getComputedStyle(svgText).fill);
    else check(el, node.textContent, getComputedStyle(el).color);
  }
  for (const el of document.querySelectorAll("select, input[type=search], input[type=number], input[type=text]")) {
    if (el.value) check(el, el.value, getComputedStyle(el).color);
  }
  for (const el of document.querySelectorAll("[data-echart]")) {
    if (!el.echart || !visible(el)) continue;
    const option = el.echart.getOption();
    const texts = [
      ...[...(option.xAxis ?? []), ...(option.yAxis ?? [])].filter((axis) => axis.axisLabel?.show !== false).map((axis) => ["axis label", axis.axisLabel?.color]),
      ...(option.series ?? []).filter((series) => series.label?.show).map((series) => ["value label", series.label.color]),
      ...(option.series ?? []).filter((series) => series.markLine?.label?.show !== false && series.markLine?.label?.color).map((series) => ["reference label", series.markLine.label.color]),
    ];
    const bg = background(el);
    for (const [kind, color] of texts) {
      const fg = parse(color ?? "");
      const value = fg ? ratio(over(fg, bg), bg) : 0;
      if (value < 4.5) failures.push({ text: el.getAttribute("aria-label")?.slice(0, 40) + " " + kind, ratio: Number(value.toFixed(2)), need: 4.5, color, bg: bg.map(Math.round).join(",") });
    }
  }
  return failures;
}

function controlBorders() {
  const { parse, background, ratio, visible } = eval("(" + window.__colors + ")")();
  const failures = [];
  for (const el of document.querySelectorAll("select, input[type=search], input[type=number], input[type=text], input:not([type]), .time-window, .time-refresh, .chip")) {
    if (!visible(el) || el.closest(":disabled")) continue;
    const style = getComputedStyle(el);
    if (style.borderTopStyle === "none" || parseFloat(style.borderTopWidth) < 1) continue;
    const border = parse(style.borderTopColor);
    const bg = background(el.parentElement);
    const value = ratio(border, bg);
    if (value < 3) failures.push({ control: el.getAttribute("aria-label") ?? el.className, ratio: Number(value.toFixed(2)) });
  }
  return failures;
}

function focusRing() {
  const { parse, background, ratio } = eval("(" + window.__colors + ")")();
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  const style = getComputedStyle(el);
  const offset = parseFloat(style.outlineOffset);
  const bg = background(offset < 0 ? el : el.parentElement);
  const color = parse(style.outlineColor);
  return {
    name: el.getAttribute("aria-label") ?? el.textContent.trim().slice(0, 30),
    style: style.outlineStyle,
    width: parseFloat(style.outlineWidth),
    ratio: color ? Number(ratio(color, bg).toFixed(2)) : 0,
  };
}

function targetFailures(scope) {
  const root = scope ? document.querySelector(scope) : document;
  if (!root) return [{ name: "missing scope " + scope, width: 0, height: 0 }];
  const selector = [
    "button", "select", "textarea", "summary",
    "input:not([type=checkbox]):not([type=radio])",
    ".primary-tabs a", ".settings-nav a", ".analytics-nav a", ".menu-link",
    ".facet-options label", "#palette-list [role=option]", ".top-stale a", ".action-list a", ".funnel-stage > a", ".kpi", ".toggle",
  ].join(",");
  return [...root.querySelectorAll(selector)]
    .filter((el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && !el.closest("[hidden],[aria-hidden=true]") && !el.disabled;
    })
    .map((el) => {
      const rect = el.getBoundingClientRect();
      return {
        name: (el.getAttribute("aria-label") ?? el.textContent ?? el.value ?? "").trim().replace(/\s+/g, " ").slice(0, 50),
        className: String(el.className).slice(0, 40),
        width: Math.round(rect.width * 10) / 10,
        height: Math.round(rect.height * 10) / 10,
      };
    })
    .filter((el) => el.width < 48 || el.height < 48);
}

function horizontalClipFailures() {
  return [...document.querySelectorAll("button,select,input,a,h1,h2,h3,.badge,.delta,.kpi,.cohort-tools,.top-stale")]
    .filter((el) => {
      if (!el.getClientRects().length || el.closest("[hidden],[aria-hidden=true],.sr-only,.table-wrap,.view-tabs")) return false;
      const style = getComputedStyle(el);
      return el.scrollWidth > el.clientWidth + 1 && style.overflowX === "hidden";
    })
    .map((el) => ({
      text: el.textContent.trim().replace(/\s+/g, " ").slice(0, 60),
      className: String(el.className).slice(0, 40),
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
}

async function prepare(page) {
  await page.evaluate((source) => {
    window.__colors = source;
  }, pageColors.toString());
}

async function settle(page) {
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(400);
  await prepare(page);
}

test("text has at least 4.5:1 contrast (3:1 for large text) on every screen in light and dark mode", async (t) => {
  const f = await startDashboard(t);
  const report = [];
  for (const colorScheme of schemes) {
    for (const hash of screens) {
      const page = await open(f, hash, { colorScheme });
      await settle(page);
      const failures = await page.evaluate(textContrast);
      if (failures.length) report.push({ colorScheme, hash, failures: failures.slice(0, 8) });
      await page.close();
    }
  }
  assert.deepEqual(report, []);
  assert.deepEqual(f.errors, []);
});

test("control borders and focus rings reach 3:1 against their background in light and dark mode", async (t) => {
  const f = await startDashboard(t);
  const report = [];
  for (const colorScheme of schemes) {
    for (const hash of ["#/overview", "#/analytics", "#/tasks", "#/settings"]) {
      const page = await open(f, hash, { colorScheme });
      await settle(page);
      const borders = await page.evaluate(controlBorders);
      if (borders.length) report.push({ colorScheme, hash, borders });
      for (let i = 0; i < 24; i++) {
        await page.keyboard.press("Tab");
        const ring = await page.evaluate(focusRing);
        if (ring && (ring.style === "none" || ring.width < 2 || ring.ratio < 3)) report.push({ colorScheme, hash, ring });
      }
      await page.close();
    }
    const page = await open(f, "#/tasks", { colorScheme });
    await settle(page);
    await page.getByLabel("検索", { exact: true }).focus();
    const search = await page.evaluate(focusRing);
    assert.ok(search.style !== "none" && search.width >= 2 && search.ratio >= 3, colorScheme + " search focus ring " + JSON.stringify(search));
    await page.keyboard.press("Meta+k");
    await page.getByRole("combobox", { name: "コマンド検索" }).waitFor();
    const palette = await page.evaluate(focusRing);
    assert.ok(palette.style !== "none" && palette.width >= 2 && palette.ratio >= 3, colorScheme + " palette focus ring " + JSON.stringify(palette));
    await page.close();
  }
  assert.deepEqual(report, []);
  assert.deepEqual(f.errors, []);
});

test("the time range popover stays inside the viewport at 1440px, 1280px and 390px", async (t) => {
  const f = await startDashboard(t);
  for (const width of [1440, 1280, 390]) {
    const page = await open(f, "#/overview", { viewport: { width, height: 844 } });
    await page.locator(".time-trigger").click();
    const picker = page.locator(".time-picker");
    await picker.waitFor();
    const box = await picker.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width, width + "px: popover spans " + box.x + "–" + (box.x + box.width));
    await page.close();
  }
  assert.deepEqual(f.errors, []);
});

test("the Tasks filter panel stays inside the viewport at 1440px, 1280px, 1024px and 390px", async (t) => {
  const f = await startDashboard(t);
  for (const width of [1440, 1280, 1024, 390]) {
    const page = await open(f, "#/tasks", { viewport: { width, height: 844 } });
    await page.getByRole("button", { name: /フィルター/ }).click();
    const panel = page.locator(".filter-panel");
    await panel.waitFor();
    const box = await panel.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { left: rect.left, right: rect.right, scroll: document.documentElement.scrollWidth };
    });
    assert.ok(box.left >= 0 && box.right <= width, width + "px: filter panel spans " + box.left + "–" + box.right);
    assert.equal(box.scroll, width, width + "px: page scrolls horizontally with the filter panel open");
    await page.close();
  }
  assert.deepEqual(f.errors, []);
});

test("every select draws its arrow without a blocked data: image", async (t) => {
  const f = await startDashboard(t);
  for (const colorScheme of schemes) {
    for (const hash of ["#/overview", "#/analytics", "#/tasks", "#/settings", "#/settings?chapter=metrics"]) {
      const page = await open(f, hash, { colorScheme });
      await settle(page);
      const arrows = await page.evaluate(() => [...document.querySelectorAll("select")]
        .filter((el) => el.getClientRects().length)
        .map((el) => ({ name: el.getAttribute("aria-label") ?? el.name, image: getComputedStyle(el).backgroundImage, appearance: getComputedStyle(el).appearance })));
      for (const arrow of arrows) {
        assert.ok(arrow.appearance !== "none" || /gradient/.test(arrow.image), hash + " select has no arrow: " + JSON.stringify(arrow));
        assert.doesNotMatch(arrow.image, /url\(/, hash + " select arrow loads an image: " + arrow.name);
      }
      await page.close();
    }
  }
  assert.deepEqual(f.errors, []);
});

test("Shift+Tab through the task list never hides the focused control behind sticky chrome", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/tasks", { viewport: { width: 1440, height: 960 } });
  await page.waitForFunction(() => document.querySelectorAll("table[aria-label='タスク一覧'] tbody tr").length === 30);
  await page.evaluate(() => {
    const target = document.querySelectorAll(".task-name")[20];
    const top = target.getBoundingClientRect().top + scrollY;
    const chrome = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--chrome-offset"));
    scrollTo(0, top - chrome - 44);
    target.focus({ preventScroll: true });
  });
  const hidden = [];
  for (let i = 0; i < 16; i++) {
    await page.keyboard.press("Shift+Tab");
    const state = await page.evaluate(() => {
      const el = document.activeElement;
      const rect = el.getBoundingClientRect();
      const covers = [...document.querySelectorAll(".top-bar, .context-bar, .task-table thead th")]
        .filter((node) => !node.contains(el) && ["sticky", "fixed"].includes(getComputedStyle(node).position))
        .map((node) => node.getBoundingClientRect())
        .filter((box) => box.bottom > rect.top && box.top < rect.bottom && box.right > rect.left && box.left < rect.right);
      return { name: el.textContent.trim().slice(0, 30), top: Math.round(rect.top), covered: covers.length };
    });
    if (state.covered) hidden.push(state);
  }
  assert.deepEqual(hidden, []);
  assert.deepEqual(f.errors, []);
});

test("every top-bar control has an accessible name at 390x844 and sticky chrome stays under 20% of the screen", async (t) => {
  const f = await startDashboard(t);
  for (const hash of ["#/overview", "#/analytics", "#/tasks", "#/settings"]) {
    const page = await open(f, hash, { viewport: { width: 390, height: 844 } });
    const banner = page.getByRole("banner");
    await banner.waitFor();
    const tree = await banner.ariaSnapshot();
    const unnamed = tree.split("\n").filter((line) => /^\s*- (button|link)(\s*\[.*\])?\s*$/.test(line) || /^\s*- (button|link)\s*""/.test(line));
    assert.deepEqual(unnamed, [], hash + " has unnamed controls:\n" + tree);
    const names = (await page.getByRole("banner").getByRole("link").allInnerTexts()).map((s) => s.trim()).filter(Boolean);
    for (const name of names) assert.doesNotMatch(name, /\n/, "tab label wraps: " + name);
    const sticky = await page.evaluate(() => [...document.querySelectorAll(".top-bar, .context-bar")]
      .filter((el) => getComputedStyle(el).position === "sticky")
      .reduce((sum, el) => sum + el.getBoundingClientRect().height, 0));
    assert.ok(sticky <= 844 * 0.2, hash + " sticky chrome is " + sticky + "px");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390, hash + " overflows horizontally");
    await page.close();
  }
  assert.deepEqual(f.errors, []);
});

test("the four overview KPI cards are fully visible in the first 1440x900 viewport", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/overview", { viewport: { width: 1440, height: 900 } });
  const cards = page.locator("[data-kpi]");
  await cards.first().waitFor();
  await page.waitForLoadState("networkidle");
  assert.equal(await cards.count(), 4);
  for (let i = 0; i < 4; i++) {
    const box = await cards.nth(i).boundingBox();
    assert.ok(box.y + box.height <= 900, "KPI " + i + " ends at " + (box.y + box.height));
  }
  assert.equal(await page.getByRole("heading", { level: 1 }).innerText(), "概要");
  assert.equal(await page.title(), "概要 · Vega");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "メインコンテンツへスキップ");
  assert.deepEqual(f.errors, []);
});

test("overview drilldowns keep the time range and open the same first-pass population", async (t) => {
  const f = await startDashboard(t);
  for (const [last, expected] of [["60", 0], ["360", 1]]) {
    const page = await open(f, "#/overview?last=" + last);
    const kpi = page.locator("[data-kpi=firstpass]");
    await kpi.waitFor();
    const failed = Number(/不合格 (\d+) 件/.exec(await kpi.innerText())[1]);
    assert.equal(failed, expected, "fixture first-pass failures in " + last + " minutes");
    const tabs = page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("link");
    for (const href of await tabs.evaluateAll((links) => links.map((a) => a.getAttribute("href"))))
      assert.match(href, new RegExp("last=" + last), "tab keeps the range: " + href);
    await kpi.click();
    await page.waitForFunction(() => location.hash.startsWith("#/tasks"));
    const params = new URLSearchParams(new URL(page.url()).hash.split("?")[1]);
    assert.equal(params.get("last"), last);
    assert.equal(params.get("target"), "attempts");
    assert.equal(params.get("first"), "true");
    assert.equal(params.get("passed"), "false");
    await page.getByRole("radio", { name: "レビュー試行", checked: true }).waitFor();
    await page.waitForFunction(() => !document.querySelector(".table-panel .loading"));
    await page.getByRole("status").filter({ hasText: "合格率" }).getByText(expected + " 件", { exact: true }).waitFor();
    assert.equal(await page.locator("table[aria-label='レビュー試行'] tbody tr").count(), expected);
    await page.close();
  }
  assert.deepEqual(f.errors, []);
});

test("coarse-pointer controls are at least 48 CSS px at mobile widths, including menus and dialogs", async (t) => {
  const f = await startDashboard(t);
  const report = [];
  for (const width of [320, 390]) {
    for (const hash of screens.slice(0, 5)) {
      const page = await open(f, hash, { viewport: { width, height: 844 }, hasTouch: true });
      await settle(page);
      const failures = await page.evaluate(targetFailures);
      if (failures.length) report.push({ width, hash, failures: failures.slice(0, 8) });
      await page.close();
    }
  }

  const analytics = await open(f, "#/analytics", { viewport: { width: 390, height: 844 }, hasTouch: true });
  await settle(analytics);
  await analytics.locator(".time-trigger").click();
  await analytics.locator(".time-picker").waitFor();
  const timeFailures = await analytics.evaluate(targetFailures, ".time-picker");
  if (timeFailures.length) report.push({ width: 390, hash: "#/analytics time picker", failures: timeFailures.slice(0, 8) });
  await analytics.keyboard.press("Escape");
  await analytics.getByRole("button", { name: "スループット のメニュー" }).click();
  await analytics.getByRole("menu").waitFor();
  const menuFailures = await analytics.evaluate(targetFailures, "[role=menu]");
  if (menuFailures.length) report.push({ width: 390, hash: "#/analytics chart menu", failures: menuFailures.slice(0, 8) });
  await analytics.getByRole("menuitem", { name: "指標の定義" }).click();
  await analytics.locator(".definition-panel").waitFor();
  const definitionFailures = await analytics.evaluate(targetFailures, ".definition-panel");
  if (definitionFailures.length) report.push({ width: 390, hash: "#/analytics definition dialog", failures: definitionFailures.slice(0, 8) });
  await analytics.keyboard.press("Escape");
  await analytics.close();

  const tasks = await open(f, "#/tasks", { viewport: { width: 390, height: 844 }, hasTouch: true });
  await settle(tasks);
  await tasks.getByRole("button", { name: /フィルター/ }).click();
  await tasks.locator(".filter-panel").waitFor();
  const filterFailures = await tasks.evaluate(targetFailures, ".filter-panel");
  if (filterFailures.length) report.push({ width: 390, hash: "#/tasks filter panel", failures: filterFailures.slice(0, 8) });
  await tasks.keyboard.press("Escape");
  await tasks.close();

  const overview = await open(f, "#/overview", { viewport: { width: 390, height: 844 }, hasTouch: true });
  await settle(overview);
  await overview.getByRole("button", { name: "表示", exact: true }).click();
  await overview.locator(".menu-form").waitFor();
  const displayFailures = await overview.evaluate(targetFailures, ".menu-form");
  if (displayFailures.length) report.push({ width: 390, hash: "#/overview display menu", failures: displayFailures.slice(0, 8) });
  await overview.close();

  assert.deepEqual(report, []);
  assert.deepEqual(f.errors, []);
});

test("320/390/768/1440 layouts fit without horizontal page overflow or clipped controls in light and dark at 100% and 200% effective widths", async (t) => {
  const f = await startDashboard(t);
  const hashes = screens.slice(0, 5);
  const cases = [];
  for (const physical of [320, 390, 768, 1440]) {
    for (const colorScheme of schemes) {
      for (const zoom of [1, 2]) {
        for (const hash of hashes) cases.push({ physical, colorScheme, zoom, hash, width: Math.round(physical / zoom) });
      }
    }
  }
  const measure = async ({ physical, colorScheme, zoom, hash, width }) => {
    const page = await open(f, hash, { viewport: { width, height: 844 }, colorScheme });
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(120);
    const result = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    const clipped = await page.evaluate(horizontalClipFailures);
    await page.close();
    return { physical, colorScheme, zoom, hash, width, ...result, clipped };
  };
  const report = [];
  for (let i = 0; i < cases.length; i += 4) {
    for (const result of await Promise.all(cases.slice(i, i + 4).map(measure))) {
      if (result.scrollWidth > result.clientWidth + 1 || result.clipped.length) {
        report.push({ ...result, clipped: result.clipped.slice(0, 5) });
      }
    }
  }
  assert.deepEqual(report.slice(0, 12), []);
  assert.deepEqual(f.errors, []);
});

test("multi-series charts expose non-color line, marker, decal, and legend cues", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics");
  await page.waitForLoadState("networkidle");
  await page.locator("section.chart-frame[data-chart='outcomes'] [data-echart] canvas").waitFor();
  await page.getByRole("button", { name: "比較", exact: true }).click();
  await page.locator("section.chart-frame[data-chart='group-throughput-model'] [data-echart] canvas").waitFor();
  await page.waitForTimeout(200);
  const cues = await page.evaluate(() => {
    const option = (id) => document.querySelector(`section.chart-frame[data-chart='${id}'] [data-echart]`).echart.getOption();
    const decalKey = (decal) => decal && [decal.symbol, decal.rotation, JSON.stringify(decal.dashArrayX), JSON.stringify(decal.dashArrayY)].join("/");
    const bars = option("outcomes").series.filter((s) => s.type === "bar").map((s) => decalKey(s.itemStyle?.decal));
    const cfd = option("cfd").series.filter((s) => s.type === "line").map((s) => decalKey(s.itemStyle?.decal));
    const lines = option("group-throughput-model").series.filter((s) => s.type === "line" && !s.name.includes("（")).map((s) => ({ dash: Array.isArray(s.lineStyle?.type) ? s.lineStyle.type.join(",") : s.lineStyle?.type, symbol: s.symbol }));
    const legend = [...document.querySelectorAll("section.chart-frame[data-chart='group-throughput-model'] .chart-legend .series-line-cue")].map((el) => el.outerHTML);
    const barLegend = [...document.querySelectorAll("section.chart-frame[data-chart='outcomes'] .chart-legend .series-cue")].map((el) => el.className);
    return { bars, cfd, lines, legend, barLegend };
  });
  assert.equal(new Set(cues.bars).size, cues.bars.length, "bar series use distinct decals: " + JSON.stringify(cues.bars));
  assert.equal(new Set(cues.cfd).size, cues.cfd.length, "CFD areas use distinct decals: " + JSON.stringify(cues.cfd));
  assert.ok(cues.lines.length >= 2 && new Set(cues.lines.map((s) => s.dash + "/" + s.symbol)).size === cues.lines.length, "line series use distinct dash/marker combinations: " + JSON.stringify(cues.lines));
  assert.ok(cues.lines.some((s) => s.dash !== "solid"), "at least one multi-series line is dashed");
  assert.ok(cues.legend.length >= 2 && new Set(cues.legend).size === cues.legend.length && cues.legend.some((html) => html.includes("stroke-dasharray")), "legend repeats the line cues");
  assert.ok(cues.barLegend.length > 1 && new Set(cues.barLegend).size === cues.barLegend.length && cues.barLegend.every((name) => /decal-/.test(name)), "legend repeats distinct bar decal cues");
  assert.deepEqual(f.errors, []);
});

test("keyboard operation moves focus into time and chart menus and Escape restores it", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics");
  await page.waitForLoadState("networkidle");
  await page.locator("section.chart-frame[data-chart='throughput'] [data-echart] canvas").waitFor();

  await page.locator(".time-trigger").focus();
  await page.keyboard.press("Enter");
  await page.locator(".time-picker").waitFor();
  assert.equal(await page.evaluate(() => Boolean(document.activeElement.closest(".time-picker"))), true, "time picker focus enters the dialog");
  await page.keyboard.press("Escape");
  await page.locator(".time-picker").waitFor({ state: "detached" });
  await page.waitForFunction(() => document.activeElement === document.querySelector(".time-trigger"));

  const menuButton = page.getByRole("button", { name: "スループット のメニュー" });
  await menuButton.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menu").waitFor();
  assert.equal(await page.evaluate(() => Boolean(document.activeElement.closest("[role=menu]"))), true, "chart menu focus enters the menu");
  await page.keyboard.press("Escape");
  await page.getByRole("menu").waitFor({ state: "detached" });
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "スループット のメニュー");
  await page.close();
  assert.deepEqual(f.errors, []);
});

test("reduced motion disables CSS transitions and chart animation", async (t) => {
  const f = await startDashboard(t);
  const page = await open(f, "#/analytics", { reducedMotion: "reduce" });
  await page.waitForLoadState("networkidle");
  await page.locator("section.chart-frame[data-chart='throughput'] [data-echart] canvas").waitFor();
  const motion = await page.evaluate(() => {
    const button = document.querySelector("button");
    const chart = document.querySelector("section.chart-frame[data-chart='throughput'] [data-echart]");
    return {
      transition: getComputedStyle(button).transitionDuration,
      animation: getComputedStyle(button).animationDuration,
      chartAnimation: chart.echart.getOption().animation,
    };
  });
  assert.equal(motion.transition, "0s");
  assert.equal(motion.animation, "0s");
  assert.equal(motion.chartAnimation, false);
  await page.close();
  assert.deepEqual(f.errors, []);
});
