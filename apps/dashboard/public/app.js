const byId = (id) => document.getElementById(id);
const number = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 1 });
const date = new Intl.DateTimeFormat("ja-JP", {
  dateStyle: "short",
  timeStyle: "short",
});
const periodButtons = document.querySelectorAll("[data-days]");
const form = byId("ask-form");
const submit = form.querySelector("button");
const chart = byId("chart");
let days = 1;
let overviewRequest;
let askRequest;
let displayedOverview;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function value(amount, unit = "") {
  return amount == null ? "—" : number.format(amount) + unit;
}

const metrics = [
  { label: "マージ済み", key: "merged", unit: " 件" },
  {
    label: "初回合格率",
    key: "firstPass",
    unit: "%",
    detail: (s) => `初回合格 ${s.firstPassed} / ${s.firstTotal}`,
  },
  {
    label: "レビュー合格率",
    key: "passRate",
    unit: "%",
    detail: (s) => `レビュー合格 ${s.passed} / ${s.attempts}`,
  },
  { label: "タスク作成 → マージ（中央値）", key: "cycle", unit: " 分" },
  { label: "PR 作成 → マージ（中央値）", key: "prMinutes", unit: " 分" },
  { label: "レビュー対象", key: "reviewed", unit: " 件" },
];

function metricValue(stats, key) {
  if (key === "passRate")
    return stats.attempts ? (100 * stats.passed) / stats.attempts : null;
  return stats[key];
}

function renderMetrics(overview) {
  byId("metrics").replaceChildren(
    ...metrics.map(({ label, key, unit, detail }) => {
      const card = element("article", undefined, "metric");
      card.append(
        element("h2", label),
        element(
          "strong",
          value(overview && metricValue(overview.current, key), unit),
        ),
        element(
          "p",
          overview
            ? `前期間 ${value(metricValue(overview.previous, key), unit)}`
            : "前期間 —",
        ),
      );
      if (key === "merged" && overview && overview.current.merged != null) {
        card.append(
          element(
            "p",
            "30日換算 " +
              value((overview.current.merged * 30) / days, " 件") +
              " ／ 目標 3,000 件",
            "pace",
          ),
        );
      }
      if (detail && overview)
        card.append(element("p", detail(overview.current)));
      return card;
    }),
  );
}

function svgElement(tag, attributes, label) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, val] of Object.entries(attributes))
    node.setAttribute(key, val);
  if (label !== undefined) node.textContent = label;
  return node;
}

function renderChart(series) {
  chart.replaceChildren();
  byId("chart-detail").textContent = "";
  if (!series.length) {
    chart.append(element("p", "この期間の推移データはありません。", "muted"));
    return;
  }

  const width = Math.max(220, Math.floor(chart.clientWidth));
  const height = 205;
  const left = 38;
  const right = width - 16;
  const bottom = height - 29;
  const top = 12;
  const step = Math.max(
    1,
    Math.ceil(
      Math.max(
        ...series.flatMap(({ merged, previous }) => [merged, previous]),
      ) / 4,
    ),
  );
  const x = (index) =>
    series.length === 1
      ? (left + right) / 2
      : left + ((right - left) * index) / (series.length - 1);
  const y = (amount) => bottom - ((bottom - top) * amount) / (step * 4);
  const svg = svgElement("svg", {
    viewBox: `0 0 ${width} ${height}`,
    role: "group",
    "aria-label": "マージ件数の推移",
  });
  for (let tick = 0; tick <= 4; tick++) {
    const position = y(tick * step);
    svg.append(
      svgElement("line", {
        x1: left,
        x2: right,
        y1: position,
        y2: position,
        class: "gridline",
      }),
      svgElement(
        "text",
        { x: left - 8, y: position + 4, "text-anchor": "end" },
        value(tick * step),
      ),
    );
  }
  const line = (key) =>
    series.map((point, i) => `${x(i)},${y(point[key])}`).join(" ");
  svg.append(
    svgElement("polyline", {
      points: line("previous"),
      class: "previous-line",
    }),
    svgElement("polyline", { points: line("merged"), class: "current-line" }),
  );
  const labels = Math.min(
    series.length,
    Math.max(2, Math.floor((right - left) / 68)),
  );
  const labelIndices = Array.from({ length: labels }, (_, index) =>
    labels === 1 ? 0 : Math.round((index * (series.length - 1)) / (labels - 1)),
  );
  series.forEach(({ label, merged, previous }, index) => {
    const cx = x(index);
    const cy = y(merged);
    const description = `${label}　選択期間 ${value(merged, " 件")} / 前期間 ${value(previous, " 件")}`;
    if (labelIndices.includes(index)) {
      const anchor =
        series.length === 1
          ? "middle"
          : index === 0
            ? "start"
            : index === series.length - 1
              ? "end"
              : "middle";
      svg.append(
        svgElement(
          "text",
          { x: cx, y: bottom + 21, "text-anchor": anchor },
          label,
        ),
      );
    }
    svg.append(
      svgElement("circle", {
        cx,
        cy: y(previous),
        r: 3,
        class: "mark-previous",
      }),
    );
    svg.append(svgElement("circle", { cx, cy, r: 3, class: "mark-current" }));
    const point = svgElement("circle", {
      cx,
      cy,
      r: 8,
      class: "chart-point",
      tabindex: 0,
      "aria-label": description,
    });
    point.append(svgElement("title", {}, description));
    const show = () => {
      byId("chart-detail").textContent = description;
    };
    point.addEventListener("pointerenter", show);
    point.addEventListener("focus", show);
    point.addEventListener("click", show);
    svg.append(point);
  });
  chart.append(svg);
}

function taskMessage(message) {
  const row = element("tr");
  const cell = element("td", message);
  cell.colSpan = 6;
  row.append(cell);
  byId("task-rows").replaceChildren(row);
}

function prLink(pr) {
  const label = pr == null ? "—" : "#" + pr;
  if (
    !Number.isInteger(pr) ||
    !/^[\w.-]+\/[\w.-]+$/.test(displayedOverview.repo)
  )
    return label;
  const link = element("a", label);
  link.href = "https://github.com/" + displayedOverview.repo + "/pull/" + pr;
  link.target = "_blank";
  link.rel = "noreferrer";
  return link;
}

function renderWarnings({ warnings, ciWarning, explore }) {
  const panel = byId("warnings");
  const expanded = panel.querySelector("details")?.open;
  panel.replaceChildren();
  panel.hidden = !warnings.length;
  for (const message of warnings) {
    const item = element("li", message);
    if (message === ciWarning) {
      const rows = explore.rows.filter((row) => row.ciReason);
      const details = element("details");
      details.open = !!expanded;
      details.append(
        element("summary", message + " 対象 PR " + rows.length + "件"),
      );
      const list = element("ul");
      for (const row of rows) {
        const entry = element("li");
        entry.append(
          prLink(row.pr),
          " ",
          row.prTitle || row.title,
          " · ",
          row.ciReason,
        );
        if (!row.id.startsWith("pr-")) {
          const task = element("details");
          task.append(element("summary", row.id), row.description || row.title);
          entry.append(task);
        }
        list.append(entry);
      }
      details.append(list);
      item.replaceChildren(details);
    }
    panel.append(item);
  }
}

function renderTasks(tasks) {
  if (!tasks.length) {
    taskMessage("この期間のタスクはありません。");
    return;
  }
  const sorted = [...tasks].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  byId("task-rows").replaceChildren(
    ...sorted.map((task) => {
      const row = element("tr");
      const title = element("td", task.title);
      title.append(element("small", task.id));
      const stage = element("td");
      stage.append(element("span", task.stage, "stage"));
      const pr = element("td");
      pr.append(prLink(task.pr));
      row.append(
        title,
        stage,
        pr,
        element("td", value(task.minutes, " 分")),
        element("td", value(task.failures)),
        element("td", date.format(new Date(task.at))),
      );
      return row;
    }),
  );
}

async function getJson(path, params, signal) {
  const response = await fetch(`${path}?${new URLSearchParams(params)}`, {
    signal,
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function refresh() {
  overviewRequest?.abort();
  const request = new AbortController();
  overviewRequest = request;
  byId("refresh").disabled = true;
  try {
    const overview = await getJson("/api/overview", { days }, request.signal);
    if (request.signal.aborted) return;
    displayedOverview = overview;
    byId("repo").textContent = overview.repo;
    byId("status").textContent =
      `${overview.repo} · 最終更新 ${date.format(new Date(overview.updatedAt))} · 60秒ごとに更新`;
    renderWarnings(overview);
    renderMetrics(overview);
    renderChart(overview.series);
    renderTasks(overview.tasks);
    const { ci } = overview;
    const finished = ci ? ci.success + ci.failed : 0;
    const rate = finished
      ? value((100 * ci.success) / finished, "%") + " · "
      : "";
    byId("ci").textContent = ci
      ? `CI　${rate}成功 ${ci.success} · 失敗 ${ci.failed} · 保留 ${ci.pending}`
      : "CI データなし";
  } catch {
    if (request.signal.aborted) return;
    byId("status").textContent = displayedOverview
      ? `更新に失敗しました · 最終更新 ${date.format(new Date(displayedOverview.updatedAt))}`
      : "データを取得できませんでした。更新ボタンで再試行できます。";
    if (!displayedOverview) {
      chart.replaceChildren(
        element("p", "推移を取得できませんでした。", "muted"),
      );
      taskMessage("タスクを取得できませんでした。");
    }
  } finally {
    if (overviewRequest === request) {
      overviewRequest = undefined;
      byId("refresh").disabled = false;
    }
  }
}

function clearAnswer() {
  byId("answer").hidden = true;
  byId("sources").hidden = true;
  byId("sources").replaceChildren();
}

function sourceItem(source) {
  const labels = new Map([
    ["current", "選択期間の集計"],
    ["previous", "前期間の集計"],
    ["ci", "CI の集計"],
  ]);
  const item = element("li", labels.get(source) ?? source);
  if (/^https?:\/\//i.test(source)) {
    const link = element("a", source);
    link.href = source;
    item.replaceChildren(link);
  }
  return item;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const q = byId("question").value.trim();
  if (!q) {
    byId("question").focus();
    return;
  }
  askRequest?.abort();
  const request = new AbortController();
  askRequest = request;
  clearAnswer();
  const answer = byId("answer");
  answer.hidden = false;
  answer.textContent = "回答を取得中…";
  submit.disabled = true;
  try {
    const result = await getJson("/api/ask", { days, q }, request.signal);
    if (request.signal.aborted) return;
    answer.textContent = result.answer || "この質問への回答はありません。";
    const sources = byId("sources");
    sources.replaceChildren(...result.sources.map(sourceItem));
    sources.hidden = result.sources.length === 0;
  } catch {
    if (!request.signal.aborted)
      answer.textContent =
        "回答を取得できませんでした。もう一度お試しください。";
  } finally {
    if (askRequest === request) {
      askRequest = undefined;
      submit.disabled = false;
    }
  }
});

for (const button of document.querySelectorAll(".prompts button")) {
  button.addEventListener("click", () => {
    byId("question").value = button.textContent;
    form.requestSubmit();
  });
}

for (const button of periodButtons) {
  button.addEventListener("click", () => {
    const selected = Number(button.dataset.days);
    if (days === selected) return;
    days = selected;
    for (const control of periodButtons)
      control.setAttribute("aria-pressed", String(control === button));
    askRequest?.abort();
    clearAnswer();
    submit.disabled = false;
    displayedOverview = undefined;
    renderMetrics();
    taskMessage("データを読み込み中…");
    chart.replaceChildren(element("p", "データを読み込み中…", "muted"));
    byId("chart-detail").textContent = "";
    byId("ci").textContent = "";
    byId("warnings").hidden = true;
    byId("status").textContent = "データを読み込み中…";
    refresh();
  });
}

function updateNavigation() {
  const location = window.location.hash || "#overview";
  for (const link of document.querySelectorAll("nav a")) {
    if (link.hash === location) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  }
}

let chartWidth = chart.clientWidth;
new ResizeObserver(() => {
  const width = chart.clientWidth;
  if (width !== chartWidth && displayedOverview)
    renderChart(displayedOverview.series);
  chartWidth = width;
}).observe(chart);
window.addEventListener("hashchange", updateNavigation);
byId("refresh").addEventListener("click", refresh);
updateNavigation();
renderMetrics();
refresh();
setInterval(refresh, 60_000);
