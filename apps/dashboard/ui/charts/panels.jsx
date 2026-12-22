import { useId, useMemo } from "react";
import { useApp } from "../app-context.jsx";
import { isBoolean, isStringList, useChartPref } from "../use-chart-pref.js";
import "./preferences.css";
import { axisTime, count, duration, stageName, stageNames, time, timePlotLabel, usesDateAndClock } from "../format.js";
import { Segmented } from "../primitives.jsx";
import { navigate } from "../url-state.js";
import ChartFrame from "./ChartFrame.jsx";
import EChart, { TimePlot } from "./EChart.jsx";
import TimeChart, { alpha, decalPatterns } from "./TimeChart.jsx";
import { axisStyle, baseOption, escapeHtml, useChartTheme } from "./theme.js";
import { durationTicks, logTicks, niceTicks } from "./ticks.js";

const defaultEdges = [0, 5, 15, 30, 60, 120, 240, 480, 1440];
const noHiddenGuides = [];
const quantileKeys = [["p50", "P50"], ["p75", "P75"], ["p95", "P95"]];
const quantileDash = { p50: [8, 4], p75: [4, 4], p95: [1.5, 3] };
const tooltip = (theme, extra) => ({ ...baseOption(theme).tooltip, ...extra });

function mix(a, b, weight) {
  const pa = a.match(/[\d.]+/g).map(Number);
  const pb = b.match(/[\d.]+/g).map(Number);
  return `rgb(${[0, 1, 2].map((i) => Math.round(pa[i] + (pb[i] - pa[i]) * weight)).join(", ")})`;
}

function scatterOption({ points, quantiles, hiddenGuides, range, log, theme }) {
  const lines = quantileKeys.filter(([k]) => quantiles?.[k] != null && !hiddenGuides.includes(k));
  const peak = Math.max(1, ...points.map((p) => p.minutes), ...lines.map(([k]) => quantiles[k]));
  const ticks = log ? logTicks(peak) : durationTicks(peak);
  const style = axisStyle(theme);
  const yAxis = log
    ? { type: "log", logBase: 10, min: 1, max: ticks.at(-1), axisLabel: { ...style.axisLabel, customValues: ticks, formatter: (v) => duration(v) }, axisTick: { show: false, customValues: ticks } }
    : { type: "value", min: 0, max: ticks.at(-1), interval: ticks[1] - ticks[0], axisLabel: { ...style.axisLabel, formatter: (v) => duration(v) } };
  return {
    ...baseOption(theme),
    grid: { left: 4, right: 16, top: 16, bottom: 4, containLabel: true },
    xAxis: {
      type: "time",
      min: range.from,
      max: range.to,
      ...style,
      splitNumber: 6,
      axisLabel: { ...style.axisLabel, formatter: (v) => axisTime(v, 0, range.to - range.from) },
    },
    yAxis: { ...style, axisLine: { show: false }, splitLine: { show: true, lineStyle: { color: theme.grid } }, ...yAxis },
    tooltip: tooltip(theme, {
      trigger: "item",
      formatter: ({ data }) => {
        const p = data?.task;
        if (!p) return "";
        return `<div class="chart-tip" role="status"><b>${escapeHtml(p.id)}</b><div>${escapeHtml(p.title)}</div><div>サイクルタイム <span>${escapeHtml(duration(p.minutes))}</span></div><small>${escapeHtml(time(p.mergedAt))} にマージ · クリックで詳細</small></div>`;
      },
    }),
    series: [
      {
        type: "scatter",
        symbolSize: 8,
        cursor: "pointer",
        itemStyle: { color: alpha(theme.primary, theme.dark ? 0.62 : 0.5), borderColor: theme.primary, borderWidth: 1 },
        emphasis: { scale: 1.5, itemStyle: { color: theme.primary } },
        data: points.map((p) => ({ value: [p.mergedAt, Math.max(p.minutes, log ? 1 : 0)], task: p })),
        markLine: {
          silent: true,
          symbol: "none",
          animation: false,
          label: { show: false },
          data: lines.map(([key]) => ({ yAxis: Math.max(quantiles[key], log ? 1 : 0), lineStyle: { color: theme.reference, width: 1.5, type: quantileDash[key] } })),
        },
      },
    ],
  };
}

function heatmapGrid(points, buckets, edges) {
  const usable = edges.slice(0, -1);
  const maxMinutes = Math.max(0, ...points.map((p) => p.minutes));
  const rowCount = Math.max(3, usable.findIndex((e, i) => edges[i + 1] > maxMinutes) + 1 || usable.length);
  const bands = usable.slice(0, rowCount).map((lo, i) => ({ lo, hi: edges[i + 1] }));
  const per = Math.ceil(buckets.length / Math.min(buckets.length, 48));
  const columns = Array.from({ length: Math.ceil(buckets.length / per) }, (_, i) => ({
    start: buckets[i * per].start,
    end: buckets[Math.min(buckets.length - 1, i * per + per - 1)].end,
  }));
  const grid = bands.map(() => columns.map(() => 0));
  for (const p of points) {
    const c = columns.findIndex((col) => p.mergedAt >= col.start && p.mergedAt < col.end);
    if (c < 0) continue;
    let r = bands.findIndex((b) => p.minutes >= b.lo && p.minutes < b.hi);
    if (r < 0) r = bands.length - 1;
    grid[r][c]++;
  }
  return { bands, columns, grid, peak: Math.max(1, ...grid.flat()) };
}

function bandLabel(band, last) {
  return last ? duration(band.lo) + " 以上" : duration(band.lo) + "–" + duration(band.hi);
}

function heatmapOption({ heat, theme }) {
  const { bands, columns, grid, peak } = heat;
  const span = columns.length ? columns.at(-1).end - columns[0].start : 0;
  const style = axisStyle(theme);
  const data = [];
  grid.forEach((row, r) => row.forEach((n, c) => data.push([c, r, n])));
  return {
    ...baseOption(theme),
    grid: { left: 4, right: 12, top: 8, bottom: 4, containLabel: true },
    xAxis: {
      type: "category",
      data: columns.map((c) => c.start),
      ...style,
      axisLine: { show: false },
      splitArea: { show: false },
      axisLabel: { ...style.axisLabel, formatter: (v) => axisTime(Number(v), 0, span) },
    },
    yAxis: {
      type: "category",
      data: bands.map((b) => duration(b.lo)),
      ...style,
      axisLine: { show: false },
      splitArea: { show: false },
    },
    visualMap: {
      show: false,
      type: "continuous",
      min: peak > 1 ? 1 : 0,
      max: peak,
      dimension: 2,
      seriesIndex: 0,
      inRange: { color: [mix(theme.surface, theme.primary, theme.dark ? 0.38 : 0.3), theme.primary] },
    },
    tooltip: tooltip(theme, {
      trigger: "item",
      formatter: ({ value }) => {
        const [c, r, n] = value;
        const col = columns[c];
        return `<div class="chart-tip" role="status"><b>${escapeHtml(time(col.start))} – ${escapeHtml(time(col.end))}</b><div>所要時間 <span>${escapeHtml(bandLabel(bands[r], r === bands.length - 1))}</span></div><div>マージ <span>${n} 件</span></div></div>`;
      },
    }),
    series: [
      {
        type: "heatmap",
        data: data.filter(([, , n]) => n > 0),
        itemStyle: { borderColor: theme.surface, borderWidth: 2, borderRadius: 3 },
        emphasis: { itemStyle: { borderColor: theme.ink, borderWidth: 1.5 } },
        z: 2,
      },
      {
        type: "heatmap",
        data: data.filter(([, , n]) => n === 0),
        itemStyle: { color: theme.track, borderColor: theme.surface, borderWidth: 2, borderRadius: 3 },
        emphasis: { itemStyle: { borderColor: theme.ink, borderWidth: 1.5 } },
        z: 1,
      },
    ],
  };
}

export function CycleTimePanel({ tasks, dist, range, buckets }) {
  const theme = useChartTheme();
  const [mode, setMode] = useChartPref("cycleMode", "scatter", (value) => ["scatter", "heatmap"].includes(value));
  const [log, setLog] = useChartPref("cycleLog", false, isBoolean);
  const [hiddenGuides, setHiddenGuides] = useChartPref("cycleScatterHiddenGuides", noHiddenGuides, isStringList);
  const logHelp = useId();
  const points = useMemo(
    () => tasks.filter((t) => t.mergedAt != null && t.minutes != null && t.mergedAt >= range.from && t.mergedAt < range.to),
    [tasks, range.from, range.to],
  );
  const q = dist?.quantiles;
  const heat = useMemo(() => heatmapGrid(points, buckets, dist?.edges ?? defaultEdges), [points, buckets, dist?.edges]);
  const option = useMemo(
    () => (mode === "scatter" ? scatterOption({ points, quantiles: q, hiddenGuides, range, log, theme }) : heatmapOption({ heat, theme })),
    [mode, points, q, hiddenGuides, range, log, theme, heat],
  );
  const yValues = useMemo(() => points.map((p) => Math.max(p.minutes, log ? 1 : 0)), [points, log]);
  const starts = useMemo(() => heat.columns.map((c) => c.start), [heat]);
  const label =
    "サイクルタイム分布（" + (mode === "scatter" ? "散布図" : "ヒートマップ") + "）: " + count(points.length) + " 件、" +
    quantileKeys.map(([key, name]) => name + " " + duration(q?.[key])).join("、");
  return (
    <ChartFrame
      id="cycle-distribution"
      numeric={mode === "scatter"}
      resizable
      log={log}
      title="サイクルタイム分布"
      definition={{ metric: "cycle.p50", text: "マージされたタスクごとの、作成からマージまでの時間。点をクリックするとタスクを開きます。", formula: "ヒートマップは時間 × 所要時間の件数です。" }}
      columns={[{ key: "id", label: "タスク" }, { key: "mergedAtText", label: "マージ" }, { key: "minutes", label: "分", num: true }]}
      rows={points.map((p) => ({ ...p, mergedAtText: time(p.mergedAt) }))}
      height={260}
      empty={!points.length ? "この期間にマージされたタスクがありません。" : null}
      controls={
        <>
          <Segmented label="表示形式" value={mode} options={[["scatter", "散布図"], ["heatmap", "ヒートマップ"]]} onChange={setMode} />
          {mode === "scatter" && (
            <label className="toggle"><input type="checkbox" checked={log} aria-describedby={logHelp} onChange={(e) => setLog(e.target.checked)} />対数軸</label>
          )}
          {mode === "scatter" && <small className="axis-help" id={logHelp}>1分、10分、100分のように、10倍ごとに同じ間隔で表示します。</small>}
        </>
      }
      footer={
        <div className="chart-legend">
          <span>{count(points.length)} 件</span>
          {mode === "scatter" && quantileKeys.map(([key, name]) => (
            <button type="button" className="legend-toggle" key={key} aria-pressed={!hiddenGuides.includes(key)}
              onClick={() => setHiddenGuides(hiddenGuides.includes(key) ? hiddenGuides.filter((entry) => entry !== key) : [...hiddenGuides, key])}>
              <svg width="22" height="8" aria-hidden="true"><line x1="0" x2="22" y1="4" y2="4" stroke="var(--chart-reference)" strokeWidth="2" strokeDasharray={quantileDash[key].join(" ")} /></svg>
              {name} {duration(q?.[key])}
            </button>
          ))}
          {mode !== "scatter" && (
            <>
              <span><i className="heat-ramp" aria-hidden="true" />少ない → 多い（最大 {heat.peak} 件）</span>
              <span>P50 {duration(q?.p50)} · P75 {duration(q?.p75)} · P95 {duration(q?.p95)}</span>
            </>
          )}
        </div>
      }
    >
      {({ height }) => (
        <EChart
          option={option}
          yValues={mode === "scatter" ? yValues : undefined}
          yUnit=" 分"
          height={height}
          label={label}
          axis={mode === "scatter" ? { time: true } : { starts }}
          data-mode={mode}
          events={{ click: (event) => event.data?.task && navigate({ task: event.data.task.id }) }}
        />
      )}
    </ChartFrame>
  );
}

const dwellOrder = ["created", "base-result-recorded", "in-progress", "checks-passed", "review-passed"];

function dwellOption({ rows, worst, theme }) {
  const ticks = durationTicks(Math.max(1, ...rows.map((r) => r.p90 ?? r.p50 ?? 0)), { count: 4 });
  const style = axisStyle(theme);
  const colors = rows.map((r) => theme.color(`var(--stage-${r.stage})`));
  const valueLabel = { show: true, position: "right", distance: 6, color: theme.ink2, fontSize: 11, fontFamily: theme.font, formatter: ({ value }) => duration(value) };
  return {
    ...baseOption(theme),
    grid: { left: 4, right: 56, top: 4, bottom: 4, containLabel: true },
    xAxis: {
      type: "value",
      min: 0,
      max: ticks.at(-1),
      interval: ticks[1] - ticks[0],
      ...style,
      axisLine: { show: false },
      splitLine: { show: true, lineStyle: { color: theme.grid } },
      axisLabel: { ...style.axisLabel, formatter: (v) => duration(v) },
    },
    yAxis: {
      type: "category",
      inverse: true,
      data: rows.map((r) => r.name),
      ...style,
      axisLabel: {
        ...style.axisLabel,
        hideOverlap: false,
        formatter: (name) => (name === worst?.name ? `{worst|${name}}` : name),
        rich: { worst: { color: theme.ink, fontWeight: 700, fontSize: 12, fontFamily: theme.font } },
      },
    },
    tooltip: tooltip(theme, {
      trigger: "axis",
      axisPointer: { type: "shadow", shadowStyle: { color: alpha(theme.cursor, 0.14) } },
      formatter: (params) => {
        const row = rows[params?.[0]?.dataIndex ?? -1];
        if (!row) return "";
        return `<div class="chart-tip" role="status"><b>${escapeHtml(row.name)}</b><div>P50（中央値） <span>${escapeHtml(duration(row.p50))}</span></div><div>P90 <span>${escapeHtml(duration(row.p90))}</span></div><small>n=${row.count ?? "—"}</small></div>`;
      },
    }),
    series: [
      {
        name: "P50（中央値）",
        type: "bar",
        barMaxWidth: 12,
        barGap: "30%",
        barCategoryGap: "34%",
        emphasis: { disabled: true },
        label: valueLabel,
        data: rows.map((r, i) => ({ value: r.p50, itemStyle: { color: colors[i], borderRadius: [0, 3, 3, 0] } })),
      },
      {
        name: "P90",
        type: "bar",
        barMaxWidth: 12,
        emphasis: { disabled: true },
        label: valueLabel,
        data: rows.map((r, i) => ({ value: r.p90, itemStyle: { color: alpha(colors[i], theme.dark ? 0.3 : 0.22), borderColor: colors[i], borderWidth: 1.5, borderRadius: [0, 3, 3, 0] } })),
      },
    ],
  };
}

export function DwellPanel({ flow }) {
  const theme = useChartTheme();
  const rows = useMemo(
    () =>
      dwellOrder
        .filter((stage) => flow?.dwell?.[stage])
        .map((stage) => ({
          stage,
          name: stage === "review-passed" ? "レビュー通過 → マージ" : stageName(stage),
          p50: flow.dwell[stage].p50,
          p90: flow.dwell[stage].p90,
          count: flow.dwell[stage].count,
        })),
    [flow],
  );
  const worst = rows.reduce((a, b) => ((b.p90 ?? 0) > (a?.p90 ?? 0) ? b : a), null);
  const option = useMemo(() => dwellOption({ rows, worst, theme }), [rows, worst, theme]);
  const label = "工程別の滞在時間: " + rows.map((r) => r.name + " P50 " + duration(r.p50) + "、P90 " + duration(r.p90)).join("。");
  return (
    <ChartFrame
      id="stage-dwell"
      resizable
      title="工程別の滞在時間"
      definition={{ metric: "dwell.p90", text: "各工程に滞在した時間の P50 と P90。最も長い工程が流れの詰まりです。", formula: "「レビュー通過 → マージ」はレビュー通過後にマージされるまでの待ち時間です。" }}
      columns={[{ key: "name", label: "工程" }, { key: "p50", label: "P50（分）", num: true }, { key: "p90", label: "P90（分）", num: true }, { key: "count", label: "n", num: true }]}
      rows={rows}
      height={Math.max(200, rows.length * 48 + 36)}
      empty={flow && !rows.length ? "この期間に完了した工程がありません。" : null}
      footer={
        <>
          <div className="chart-legend">
            <span><i style={{ background: "var(--ink-secondary)" }} />P50（中央値）</span>
            <span><i className="outline" style={{ borderColor: "var(--ink-secondary)" }} />P90</span>
          </div>
          {worst && <small className="secondary" role="status">最も待ち時間が長い工程: <b>{worst.name}</b>（P90 {duration(worst.p90)}）</small>}
        </>
      }
    >
      {({ height }) => <EChart option={option} height={height} label={label} />}
    </ChartFrame>
  );
}

const cfdStages = ["created", "base-result-recorded", "in-progress", "checks-passed", "review-passed", "merged", "stopped"];
function cfdDecal(stage, dark) {
  const shape = decalPatterns[cfdStages.indexOf(stage) % decalPatterns.length];
  return { ...shape, color: dark ? "rgba(255,255,255,.42)" : "rgba(23,32,43,.3)" };
}

function cfdOption({ points, stepMs, visible, theme }) {
  const ticks = niceTicks(Math.max(0, ...points.map((p) => visible.reduce((sum, s) => sum + (p[s] ?? 0), 0))));
  const span = (points.at(-1)?.t ?? 0) - (points[0]?.t ?? 0);
  const dateAndClock = usesDateAndClock(stepMs, span);
  const style = axisStyle(theme);
  return {
    ...baseOption(theme),
    grid: { left: dateAndClock ? 24 : 4, right: dateAndClock ? 24 : 12, top: 12, bottom: 4, containLabel: true },
    xAxis: {
      type: "time",
      min: points[0]?.t,
      max: points.at(-1)?.t,
      ...style,
      splitNumber: dateAndClock ? 24 : 6,
      axisLabel: { ...style.axisLabel, formatter: (v) => timePlotLabel(v, stepMs, span), ...(dateAndClock ? { showMinLabel: true, showMaxLabel: true } : {}) },
      axisPointer: { show: true, type: "line", lineStyle: { color: theme.cursor }, label: { show: false } },
    },
    yAxis: {
      type: "value",
      min: 0,
      max: ticks.at(-1),
      interval: ticks[1] - ticks[0],
      ...style,
      axisLine: { show: false },
      splitLine: { show: true, lineStyle: { color: theme.grid } },
    },
    tooltip: tooltip(theme, {
      trigger: "axis",
      formatter: (params) => {
        const row = points[params?.[0]?.dataIndex ?? -1];
        if (!row) return "";
        const lines = [...visible].reverse().map((s) => `<div><i style="background:${theme.color(`var(--stage-${s})`)}"></i>${escapeHtml(stageNames[s])}<span>${escapeHtml(count(row[s]))} 件</span></div>`);
        return `<div class="chart-tip" role="status"><b>${escapeHtml(time(row.t))} 直前</b>${lines.join("")}</div>`;
      },
    }),
    series: visible.map((s) => {
      const color = theme.color(`var(--stage-${s})`);
      return {
        name: stageNames[s],
        type: "line",
        stack: "cfd",
        step: "end",
        symbol: "none",
        data: points.map((p) => [p.t, p[s] ?? 0]),
        lineStyle: { color: theme.surface, width: 1 },
        areaStyle: { color, opacity: 0.9 },
        itemStyle: { color, decal: cfdDecal(s, theme.dark) },
        emphasis: { disabled: true },
      };
    }),
  };
}

export function CfdPanel({ flow, flowSeries, error }) {
  const statusSeries = flow?.statusSeries;
  const errorMessage = error ? "この期間と粒度ではフローデータを取得できません。" : null;
  const theme = useChartTheme();
  const [mode, setMode] = useChartPref("flowMode", "cfd", (value) => ["cfd", "wip", "flow"].includes(value));
  const [hidden, setHidden] = useChartPref("hiddenStages", ["merged", "stopped"], (value) =>
    Array.isArray(value) && value.every((stage) => cfdStages.includes(stage)));
  const points = useMemo(() => (statusSeries ?? []).map((p) => ({ ...p, t: Date.parse(p.at) })), [statusSeries]);
  const hiddenKey = hidden.join();
  const visible = useMemo(() => cfdStages.filter((s) => !hidden.includes(s)), [hiddenKey]);
  const yValues = useMemo(() => visible.length
    ? points.map((p) => visible.reduce((sum, stage) => sum + (p[stage] ?? 0), 0)) : [], [points, visible]);
  const { zone } = useApp();
  const stepMs = flow?.stepMs;
  const option = useMemo(() => cfdOption({ points, stepMs, visible, theme }), [points, stepMs, visible, theme, zone]);
  const controls = (
    <Segmented label="表示" value={mode} options={[["cfd", "累積フロー"], ["wip", "仕掛かり"], ["flow", "到着と完了"]]} onChange={setMode} />
  );
  if (mode !== "cfd") {
    return (
      <TimeChart
        id={mode === "wip" ? "wip" : "arrivals-departures"}
        title={mode === "wip" ? "仕掛かり（WIP）" : "到着と完了"}
        definition={{ metric: mode === "wip" ? "wip" : "arrivals", text: mode === "wip" ? "区間末時点で未完了のタスク数。" : "区間ごとに作成されたタスクと、マージまたは停止で離れたタスク。" }}
        data={flow}
        empty={errorMessage}
        series={flowSeries[mode]}
        kind={mode === "wip" ? "line" : "bar"}
        bucketCount={mode === "flow"}
        controls={controls}
      />
    );
  }
  const last = points.at(-1);
  const label = "累積フロー図: " + (last ? time(last.t) + " 時点で " + visible.map((s) => stageNames[s] + " " + count(last[s]) + " 件").join("、") : "データなし");
  return (
    <ChartFrame
      id="cfd"
      numeric
      title="累積フロー図"
      definition={{ metric: "wip", text: "各時点で各工程にあるタスク数の積み上げ。帯が太くなる工程が滞留しています。", formula: "色は工程の色と一致します。" }}
      columns={[{ key: "label", label: "時点" }, ...cfdStages.map((s) => ({ key: s, label: stageNames[s], num: true }))]}
      rows={points.map((p) => ({ ...p, label: time(p.t) }))}
      height={260}
      controls={controls}
      empty={errorMessage ?? (!flow ? "読み込み中…" : !points.length ? "データがありません。" : null)}
      footer={
        <div className="chart-legend" role="group" aria-label="表示する工程">
          {cfdStages.map((s) => (
            <button type="button" key={s} className="legend-toggle" aria-pressed={!hidden.includes(s)} onClick={() => setHidden(hidden.includes(s) ? hidden.filter((h) => h !== s) : [...hidden, s])}>
              <i className={"series-cue decal-" + (cfdStages.indexOf(s) % decalPatterns.length)} style={{ "--swatch": `var(--stage-${s})` }} aria-hidden="true" />{stageNames[s]}
            </button>
          ))}
        </div>
      }
    >
      {({ height }) => <TimePlot title="累積フロー図" count={points.length} option={option} height={height} yValues={yValues} yUnit=" 件" label={label} axis={{ time: true }} />}
    </ChartFrame>
  );
}
