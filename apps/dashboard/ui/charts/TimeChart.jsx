import { useMemo, useState } from "react";
import { useApp } from "../app-context.jsx";
import { clock, number, time, timePlotLabel, usesDateAndClock } from "../format.js";
import { isStringList, useChartPref } from "../use-chart-pref.js";
import ChartFrame from "./ChartFrame.jsx";
import { TimePlot, useCoarsePointer } from "./EChart.jsx";
import { useChartSync } from "./sync.jsx";
import { axisStyle, baseOption, escapeHtml, useChartTheme } from "./theme.js";
import { durationTicks, niceTicks, rateTicks } from "./ticks.js";

export const LOW_N = 3;
const lineCues = [
  { type: "solid", symbol: "circle" },
  { type: [7, 4], symbol: "triangle" },
  { type: [2, 3], symbol: "diamond" },
  { type: [9, 3, 2, 3], symbol: "rect" },
  { type: [12, 4], symbol: "circle" },
  { type: [4, 2, 4, 6], symbol: "triangle" },
  { type: [1, 3], symbol: "diamond" },
  { type: [10, 3, 2, 3, 2, 3], symbol: "rect" },
];
const categoryPalette = [
  ["rgb(53, 91, 214)", "rgb(157, 184, 255)"],
  ["rgb(8, 116, 86)", "rgb(85, 201, 169)"],
  ["rgb(185, 108, 16)", "rgb(232, 169, 78)"],
  ["rgb(36, 118, 173)", "rgb(105, 180, 236)"],
  ["rgb(179, 49, 61)", "rgb(240, 130, 144)"],
  ["rgb(79, 117, 38)", "rgb(156, 195, 107)"],
  ["rgb(111, 127, 148)", "rgb(150, 165, 186)"],
  ["rgb(136, 71, 168)", "rgb(202, 147, 220)"],
];

export function comparisonCue(index, dark) {
  const slot = index % categoryPalette.length;
  return { ...lineCues[slot], line: true, color: categoryPalette[slot][Number(dark)] };
}

export const decalPatterns = [
  { symbol: "rect", symbolSize: 1, rotation: Math.PI / 6, dashArrayX: [1, 0], dashArrayY: [2, 5] },
  { symbol: "circle", symbolSize: 0.8, rotation: 0, dashArrayX: [[8, 8], [0, 8, 8, 0]], dashArrayY: [6, 0] },
  { symbol: "triangle", symbolSize: 0.75, rotation: 0, dashArrayX: [[9, 9], [0, 9, 9, 0]], dashArrayY: [7, 2] },
  { symbol: "rect", symbolSize: 1, rotation: -Math.PI / 4, dashArrayX: [1, 0], dashArrayY: [4, 3] },
  { symbol: "rect", symbolSize: 1, rotation: 0, dashArrayX: [[6, 6], [0, 6, 6, 0]], dashArrayY: [6, 0] },
  { symbol: "rect", symbolSize: 1, rotation: Math.PI / 4, dashArrayX: [[1, 0], [1, 6]], dashArrayY: [1, 0, 6, 0] },
  { symbol: "circle", symbolSize: 0.55, rotation: 0, dashArrayX: [[4, 4], [0, 4, 4, 0]], dashArrayY: [4, 0] },
];
function seriesCues(series, kind, theme) {
  const { dark } = theme;
  const lineCount = series.filter((s) => kind !== "bar" || s.line).length;
  const barCount = kind === "bar" ? series.filter((s) => !s.line).length : 0;
  const cues = new Map();
  let lineIndex = 0;
  let barIndex = 0;
  for (const s of series) {
    if (kind !== "bar" || s.line) {
      const cue = lineCues[lineCount > 1 ? lineIndex++ % lineCues.length : 0];
      cues.set(s.id, s.cue ?? { ...cue, line: true, color: theme.color(s.color) });
    } else {
      const index = barIndex++;
      cues.set(s.id, {
        color: theme.color(s.color),
        decalIndex: index % decalPatterns.length,
        decal: barCount > 1
          ? { ...decalPatterns[index % decalPatterns.length], color: dark ? "rgba(255,255,255,.42)" : "rgba(23,32,43,.3)" }
          : null,
      });
    }
  }
  return cues;
}
const annotationColor = {
  ci: "var(--status-negative)",
  stop: "var(--status-warning)",
  policy: "var(--status-info)",
};
export const annotationName = { ci: "CI 失敗", stop: "停止", policy: "ポリシー変更" };

export function alpha(rgb, a) {
  const [r, g, b] = rgb.match(/[\d.]+/g).map(Number);
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export function buildRows(buckets, series) {
  return buckets.map((bucket, i) => {
    const row = { t: bucket.start, end: bucket.end, partial: bucket.partial };
    for (const s of series) {
      row["v_" + s.id] = s.values?.[i] ?? null;
      row["n_" + s.id] = s.n?.[i] ?? null;
      if (s.compare) {
        row["c_" + s.id] = s.compare.values?.[i] ?? null;
        row["cn_" + s.id] = s.compare.n?.[i] ?? null;
      }
    }
    return row;
  });
}

function tooltipHtml(row, series, cues, fmt) {
  const lines = series.map((s) => {
    const v = row["v_" + s.id];
    const n = row["n_" + s.id];
    const c = row["c_" + s.id];
    const cue = cues.get(s.id);
    const swatch = cue.line ? lineSample(cue) : `<i style="background:${escapeHtml(cue.color)}"></i>`;
    return (
      `<div${s.mergeCount && v > 0 ? ' class="has-merges"' : ""}>${swatch}${escapeHtml(s.label)}<span>${v == null ? "—" : escapeHtml(fmt(v, s))}</span>` +
      (n != null && !s.mergeCount ? `<small>n=${escapeHtml(n)}</small>` : "") +
      "</div>" +
      (s.compare && c != null ? `<small class="cmp">比較 ${escapeHtml(fmt(c, s))}（n=${escapeHtml(row["cn_" + s.id] ?? "—")}）</small>` : "")
    );
  });
  return (
    `<div class="chart-tip" role="status"><b>${escapeHtml(time(row.t))} – ${escapeHtml(clock(row.end))}</b>` +
    (row.partial ? '<small class="partial-note">未完了の区間</small>' : "") +
    lines.join("") +
    "</div>"
  );
}

function yScale({ series, domain, referenceY, axis }) {
  if (domain) {
    const ticks = domain[0] === 0 && domain[1] === 100 ? rateTicks : niceTicks(domain[1]);
    return { min: domain[0], max: domain[1], interval: ticks[1] - ticks[0] };
  }
  const finite = (list) => (list ?? []).filter(Number.isFinite);
  const main = Math.max(0, referenceY?.value ?? 0, ...series.flatMap((s) => finite(s.values)));
  const compare = Math.max(0, ...series.flatMap((s) => finite(s.compare?.values)));
  const peak = Math.max(main, Math.min(compare, main * 1.5 || compare));
  const ticks = axis === "duration" ? durationTicks(peak) : niceTicks(peak);
  return { min: 0, max: ticks.at(-1), interval: ticks[1] - ticks[0] };
}

function stackedPeak(series) {
  const length = Math.max(0, ...series.map((s) => s.values?.length ?? 0));
  let peak = 0;
  for (let i = 0; i < length; i++) peak = Math.max(peak, series.reduce((sum, s) => sum + (s.values?.[i] ?? 0), 0));
  return peak;
}

export function timeOption({ rows, buckets, stepMs, series, kind, unit, domain, referenceY, format, stacked, axis, marks, theme, brush, allSeries = series, cues = seriesCues(allSeries, kind, theme) }) {
  const fmt = format ?? ((v) => number(v, unit ? " " + unit : ""));
  const spanMs = buckets.length ? buckets.at(-1).end - buckets[0].start : 0;
  const dateAndClock = usesDateAndClock(stepMs, spanMs);
  const scale = stacked
    ? (() => {
        const ticks = niceTicks(stackedPeak(series));
        return { min: 0, max: ticks.at(-1), interval: ticks[1] - ticks[0] };
      })()
    : yScale({ series, domain, referenceY, axis });
  const partials = rows.flatMap((r, i) => (r.partial ? [i] : []));
  const out = [];
  series.forEach((s, si) => {
    const cue = cues.get(s.id);
    const { color } = cue;
    if (kind === "bar" && !s.line) {
      out.push({
        name: s.label,
        type: "bar",
        stack: stacked ? "total" : undefined,
        barMaxWidth: 18,
        barCategoryGap: rows.length > 40 ? "14%" : "30%",
        barGap: "12%",
        itemStyle: {
          color,
          decal: cue?.decal ?? undefined,
          borderRadius: !stacked || si === series.length - 1 ? [3, 3, 0, 0] : 0,
          borderColor: stacked ? theme.surface : undefined,
          borderWidth: stacked && rows.length <= 40 ? 1 : 0,
        },
        emphasis: { disabled: true },
        data: rows.map((row) => {
          const value = row["v_" + s.id];
          if (!row.partial || !value) return value;
          return { value, itemStyle: { color: alpha(color, 0.28), borderColor: color, borderWidth: 1.25, borderType: [3, 2] } };
        }),
      });
      return;
    }
    const row = (i) => rows[i]["v_" + s.id];
    const sparse = rows.filter((_, i) => row(i) != null).length > 60;
    let lastMarker = -Infinity;
    const main = rows.map((r, i) => {
      const value = r.partial ? null : row(i);
      const n = r["n_" + s.id];
      if (value == null) return null;
      if (s.rate && n != null && n < LOW_N)
        return { value, symbol: cue.symbol, symbolSize: 8, itemStyle: { color: theme.surface, borderColor: color, borderWidth: 1.75 } };
      if (s.cue && sparse && value !== 0 && i - lastMarker >= 8) {
        lastMarker = i;
        return { value, symbolSize: 6 };
      }
      return value;
    });
    out.push({
      name: s.label,
      type: "line",
      data: main,
      showAllSymbol: true,
      symbol: cue.symbol,
      symbolSize: sparse || s.line ? 0 : 5,
      smooth: s.line ? 0.25 : false,
      lineStyle: { color, width: s.line ? 2.5 : 2, cap: "round", join: "round", type: cue.type },
      itemStyle: { color },
      connectNulls: Boolean(s.rate),
      emphasis: { disabled: true },
      z: 3,
      areaStyle: allSeries.length === 1
        ? { color: { type: "linear", x: 0, y: 0, x2: 0, y2: 1, colorStops: [{ offset: 0, color: alpha(color, theme.dark ? 0.22 : 0.16) }, { offset: 1, color: alpha(color, 0) }] } }
        : undefined,
    });
    for (const p of partials) {
      if (row(p) == null) continue;
      const step = p === 0 ? 1 : -1;
      let near = p + step;
      while (!s.keepGaps && near >= 0 && near < rows.length && (rows[near].partial || row(near) == null)) near += step;
      out.push({
        name: s.label + "（未完了）",
        type: "line",
        data: rows.map((_, i) => (i === p || i === near ? row(i) : null)),
        symbol: cue.symbol,
        symbolSize: 5,
        lineStyle: { color: alpha(color, 0.6), width: 2, type: [4, 4] },
        itemStyle: { color: theme.surface, borderColor: alpha(color, 0.8), borderWidth: 1.5 },
        connectNulls: true,
        emphasis: { disabled: true },
        silent: true,
        z: 2,
      });
    }
  });
  for (const s of series.filter((s) => s.compare)) {
    out.push({
      name: s.label + "（比較）",
      type: "line",
      step: kind === "bar" ? "middle" : false,
      data: rows.map((row) => {
        const c = row["c_" + s.id];
        if (c == null) return null;
        if (c > scale.max) return { value: scale.max, symbol: "triangle", symbolSize: 9, itemStyle: { color: theme.previous } };
        return c;
      }),
      symbol: "none",
      lineStyle: { color: theme.previous, width: 1.5, type: [3, 3] },
      itemStyle: { color: theme.previous },
      emphasis: { disabled: true },
      silent: true,
      z: 4,
    });
  }
  const host = out[0];
  if (host && referenceY) {
    host.markLine = {
      silent: true,
      symbol: "none",
      animation: false,
      lineStyle: { color: theme.reference, width: 1.5, type: [6, 4] },
      label: {
        position: "insideEndTop",
        formatter: referenceY.short ?? "目標",
        color: theme.reference,
        fontSize: 11,
        fontWeight: 600,
        backgroundColor: theme.surface,
        padding: [1, 4],
        borderRadius: 3,
      },
      data: [{ yAxis: referenceY.value }],
    };
  }
  if (host && marks?.length) {
    host.markLine = {
      ...(host.markLine ?? { silent: true, symbol: "none", animation: false }),
      data: [
        ...(host.markLine?.data ?? []),
        ...marks.map((m) => ({
          xAxis: m.index,
          lineStyle: { color: theme.color(annotationColor[m.kind]), width: 1.5, type: [2, 3] },
          label: { show: true, position: "end", formatter: "▼", color: theme.color(annotationColor[m.kind]), fontSize: 10, backgroundColor: "transparent", padding: 0 },
        })),
      ],
    };
  }
  const style = axisStyle(theme);
  return {
    ...baseOption(theme),
    grid: { left: dateAndClock ? 24 : 4, right: dateAndClock ? 24 : 12, top: 18, bottom: 4, containLabel: true },
    xAxis: {
      type: "category",
      data: rows.map((r) => r.t),
      boundaryGap: true,
      ...style,
      axisLabel: { ...style.axisLabel, formatter: (v) => timePlotLabel(Number(v), stepMs, spanMs), ...(dateAndClock ? { showMinLabel: true, showMaxLabel: true } : {}) },
      axisPointer: { show: true, type: kind === "bar" ? "shadow" : "line", lineStyle: { color: theme.cursor, width: 1 }, shadowStyle: { color: alpha(theme.cursor, theme.dark ? 0.18 : 0.14) }, label: { show: false } },
    },
    yAxis: {
      type: "value",
      ...scale,
      ...style,
      axisLine: { show: false },
      splitLine: { show: true, lineStyle: { color: theme.grid, width: 1 } },
      axisLabel: { ...style.axisLabel, formatter: (v) => (format ? format(v) : number(v)) },
    },
    tooltip: {
      ...baseOption(theme).tooltip,
      trigger: "axis",
      formatter: (params) => {
        const row = rows[params?.[0]?.dataIndex ?? -1];
        return row ? tooltipHtml(row, series, cues, fmt) : "";
      },
    },
    brush: brush
      ? {
          toolbox: [],
          xAxisIndex: 0,
          brushType: "lineX",
          brushMode: "single",
          transformable: false,
          throttleType: "fixRate",
          throttleDelay: 16,
          brushStyle: { color: alpha(theme.accent, 0.14), borderColor: alpha(theme.accent, 0.55), borderWidth: 1 },
          outOfBrush: { colorAlpha: 0.35 },
        }
      : undefined,
    series: out,
  };
}

function summary(title, rows, series, fmt) {
  if (!rows.length) return title + ": データなし";
  const parts = series.map((s) => {
    const values = rows.map((r) => r["v_" + s.id]).filter(Number.isFinite);
    if (!values.length) return s.label + " データなし";
    return s.label + " 最新 " + fmt(values.at(-1), s) + "、最大 " + fmt(Math.max(...values), s);
  });
  return title + "（" + time(rows[0].t) + " から " + rows.length + " 区間）: " + parts.join("、");
}

function Plot({ title, rows, buckets, stepMs, series, allSeries, cues, kind, unit, domain, referenceY, format, height, stacked, axis }) {
  const app = useApp();
  const sync = useChartSync();
  const theme = useChartTheme();
  const coarse = useCoarsePointer();
  const [selection, setSelection] = useState(null);
  const starts = useMemo(() => buckets.map((b) => b.start), [buckets]);
  const marks = useMemo(() => {
    if (!sync.annotations.enabled) return [];
    const out = [];
    for (const e of sync.annotations.events) {
      if (!annotationColor[e.kind]) continue;
      let index = -1;
      for (let i = 0; i < buckets.length; i++) if (buckets[i].start <= e.at) index = i;
      if (index >= 0 && e.at < buckets.at(-1).end) out.push({ kind: e.kind, index });
    }
    return out;
  }, [sync.annotations, buckets]);
  const option = useMemo(
    () => timeOption({ rows, buckets, stepMs, series, allSeries, cues, kind, unit, domain, referenceY, format, stacked, axis, marks, theme, brush: !coarse }),
    [rows, buckets, stepMs, series, allSeries, cues, kind, unit, domain, referenceY, format, stacked, axis, marks, theme, coarse, app.zone],
  );
  const fmt = format ?? ((v) => number(v, unit ? " " + unit : ""));
  const indexRange = (chart, area) => {
    const [x0, x1] = area.range;
    const toIndex = (x) => Math.max(0, Math.min(buckets.length - 1, Math.round(chart.convertFromPixel({ xAxisIndex: 0 }, x))));
    return [toIndex(Math.min(x0, x1)), toIndex(Math.max(x0, x1))];
  };
  const events = {
    brush(event, chart) {
      const area = event.areas?.[0];
      if (!area?.range) return setSelection(null);
      const [a, b] = indexRange(chart, area);
      setSelection(a === b ? null : { from: buckets[a].start, to: buckets[b].end });
    },
    brushEnd(event, chart) {
      const area = event.areas?.[0];
      setSelection(null);
      if (!area?.range) return;
      const [a, b] = indexRange(chart, area);
      chart.dispatchAction({ type: "brush", areas: [] });
      if (a === b) return;
      const from = buckets[a].start;
      const to = Math.min(buckets[b].end, Date.now());
      if (to - from < 60_000) return;
      app.setRange({ from, to }, { zoom: true });
    },
  };
  const arm = (chart) => chart.dispatchAction({ type: "takeGlobalCursor", key: "brush", brushOption: { brushType: "lineX", brushMode: "single" } });
  return (
    <TimePlot
      count={rows.length}
      title={title}
      className="plot-area"
      option={option}
      height={height}
      label={summary(title, rows, series, fmt)}
      axis={{ starts }}
      events={coarse ? undefined : events}
      onSet={coarse ? undefined : arm}
      data-marks={marks.length}
      onDoubleClick={coarse ? undefined : () => app.zoomBack()}
    >
      {selection && (
        <div className="brush-label" role="status">
          {time(selection.from)} – {clock(selection.to)} を拡大
        </div>
      )}
    </TimePlot>
  );
}

const cueMarkers = {
  circle: '<circle cx="16" cy="5" r="3" />',
  triangle: '<path d="M16 1.5 19.5 8h-7Z" />',
  diamond: '<path d="M16 1 20 5 16 9 12 5Z" />',
  rect: '<rect x="13" y="2" width="6" height="6" />',
};

function lineSample(cue) {
  const color = escapeHtml(cue.color);
  const dash = Array.isArray(cue.type) ? ` stroke-dasharray="${cue.type.join(" ")}"` : "";
  return `<svg class="series-line-cue" style="color:${color}" width="32" height="10" viewBox="0 0 32 10" aria-hidden="true" focusable="false"><line x1="1" x2="31" y1="5" y2="5" stroke="currentColor" stroke-width="2"${dash}/><g fill="currentColor">${cueMarkers[cue.symbol]}</g></svg>`;
}

function SeriesCue({ cue }) {
  if (cue.line) return <span className="series-sample" dangerouslySetInnerHTML={{ __html: lineSample(cue) }} />;
  return <i className={"series-cue" + (cue.decal ? " decal-" + cue.decalIndex : "")} style={{ "--swatch": cue.color }} />;
}

export function Legend({ series, cues, partial, reference, sparse, hidden = [], onToggle }) {
  return (
    <div className="chart-legend" role={onToggle ? "group" : undefined} aria-label={onToggle ? "表示する系列" : undefined}>
      {series.map((s) => onToggle ? (
        <button type="button" className="legend-toggle" key={s.id} aria-pressed={!hidden.includes(s.id)} onClick={() => onToggle(s.id)}>
          <SeriesCue cue={cues.get(s.id)} />{s.label}
        </button>
      ) : (
        <span key={s.id}><SeriesCue cue={cues.get(s.id)} />{s.label}</span>
      ))}
      {reference && <span><i className="line" style={{ color: "var(--chart-reference)" }} />{reference.label}</span>}
      {series.some((s) => s.compare && !hidden.includes(s.id)) && <span><i className="cmp-swatch" />比較期間</span>}
      {sparse && <span><i className="hollow" />母数 {LOW_N} 件未満の区間</span>}
      {partial && <span><i className="partial-swatch" />未完了の区間</span>}
    </div>
  );
}

export default function TimeChart({
  id,
  title,
  badge,
  definition,
  data,
  series,
  kind = "line",
  unit = "",
  domain,
  referenceY,
  format,
  stacked = false,
  controls,
  footer,
  columns,
  height = 260,
  axis,
  empty,
}) {
  const theme = useChartTheme();
  const cues = useMemo(() => seriesCues(series, kind, theme), [series, kind, theme]);
  const [hidden, setHidden] = useChartPref("series:" + id, [], isStringList);
  const visible = useMemo(() => series.filter((s) => !hidden.includes(s.id)), [series, hidden]);
  const toggleSeries = (key) => setHidden(hidden.includes(key) ? hidden.filter((entry) => entry !== key) : [...hidden, key]);
  const rows = useMemo(() => (data ? buildRows(data.buckets, series) : []), [data, series]);
  const tableColumns = columns ?? [
    { key: "start", label: "開始" },
    { key: "end", label: "終了" },
    ...series.flatMap((s) => [
      { key: "v_" + s.id, label: s.label, num: true },
      { key: "n_" + s.id, label: s.label + " n", num: true },
      ...(s.compare ? [{ key: "c_" + s.id, label: s.label + "（比較）", num: true }] : []),
    ]),
  ];
  const tableRows = rows.map((r) => ({ ...r, start: time(r.t), end: time(r.end) }));
  const hasPartial = Boolean(data?.partialFrom);
  return (
    <ChartFrame
      id={id}
      title={title}
      badge={badge}
      definition={definition}
      columns={tableColumns}
      rows={tableRows}
      controls={controls}
      height={height}
      empty={empty ?? (data && !data.buckets?.length ? "この期間のデータはありません。" : null)}
      footer={
        <>
          <Legend series={series} hidden={hidden} onToggle={toggleSeries} cues={cues} partial={hasPartial} reference={referenceY} sparse={kind === "line" && visible.some((s) => s.rate && (s.n ?? []).some((n, i) => n != null && n < LOW_N && s.values?.[i] != null))} />
          {footer}
        </>
      }
    >
      {({ height: h }) =>
        data ? (
          <Plot {...{ title, rows, buckets: data.buckets, stepMs: data.stepMs, series: visible, allSeries: series, cues, kind, unit, domain, referenceY, format, stacked, axis }} height={h} />
        ) : (
          <div className="loading"><div /><div /></div>
        )
      }
    </ChartFrame>
  );
}
