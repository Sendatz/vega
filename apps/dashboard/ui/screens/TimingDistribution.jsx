import { useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import ChartFrame from "../charts/ChartFrame.jsx";
import { useChartViewport } from "../charts/viewport.jsx";
import { TimePlot } from "../charts/EChart.jsx";
import { axisStyle, baseOption, escapeHtml, useChartTheme } from "../charts/theme.js";
import { isStringList, useChartPref } from "../use-chart-pref.js";
import { axisTime, duration, exactTime, number } from "../format.js";

import { bandTime, bandWidths, timingBands, validBandWidth } from "./timing-bands.js";
const outcomes = {
  preStartCancelled: ["開始前キャンセル", "var(--status-warning)", "triangle"],
  pass: ["成功", "var(--status-positive)", "circle"],
  fail: ["失敗", "var(--status-negative)", "diamond"],
  error: ["エラー", "var(--status-warning)", "arrow"],
  cancelled: ["キャンセル", "var(--ink-secondary)", "rect"],
  other: ["その他", "var(--chart-primary)", "roundRect"],
};
const asDuration = (ms) => ms < 1000 ? number(ms, " ms", 3) : duration(ms / 60000);
const scatterColumns = [
  { key: "at", label: "完了時刻", format: exactTime },
  { key: "durationMs", label: "所要時間 (ms)", num: true },
  { key: "status", label: "結果", format: (status) => outcomes[status][0] },
  { key: "taskId", label: "タスク" },
  { key: "runId", label: "Run" },
  { key: "mode", label: "モード" },
];
const heatColumns = [
  { key: "start", label: "開始", format: exactTime },
  { key: "end", label: "終了", format: exactTime },
  { key: "band", label: "所要時間帯" },
  { key: "n", label: "計測件数", num: true },
];

const emptyHidden = [];
const stackedLayouts = {
  2: { tops: ["7%", "53%"], ratio: 0.39, height: 440, minHeight: 360 },
  3: { tops: ["6%", "37.5%", "69%"], ratio: 0.245, height: 660, minHeight: 540 },
};
const tickHeight = 15;
const validId = (id) => Number.isSafeInteger(id) && id > 0;

function validRepo(repo) {
  return typeof repo === "string" && /^[a-z0-9_-]+\/[a-z0-9_.-]+$/i.test(repo) &&
    !repo.endsWith("/.") && !repo.endsWith("/..");
}

export function actionsRunUrl(repo, runId) {
  return validRepo(repo) && validId(runId)
    ? `https://github.com/${repo}/actions/runs/${runId}` : null;
}

function sampleUrl(repo, sample, requireJob) {
  const run = actionsRunUrl(repo, sample.runId);
  if (!run) return null;
  if (validId(sample.jobId)) return run + "/job/" + sample.jobId;
  return !requireJob && sample.jobId == null ? run : null;
}

function ActionsLink({ href, children, label }) {
  return href ? <a className="timing-actions-link" href={href} target="_blank" rel="noopener noreferrer" aria-label={label}>{children}</a> : children;
}

function TimingPlot({ model, repo, jobs, measureLabel, height, panelRatio, ...props }) {
  const stacked = Boolean(panelRatio);
  const option = useMemo(() => {
    if (!model.ticks) return model.option;
    const axisHeight = Math.max(1, stacked ? height * panelRatio : height - 46);
    const interval = Math.max(0, Math.ceil(model.ticks.length * tickHeight / axisHeight - 0.001) - 1);
    const labels = (axis) => ({ ...axis, axisLabel: { ...axis.axisLabel, interval } });
    return { ...model.option, yAxis: stacked ? model.option.yAxis.map(labels) : labels(model.option.yAxis) };
  }, [model, height, stacked, panelRatio]);
  const viewport = useChartViewport();
  const [selection, setSelection] = useState(null);
  if (selection && (selection.model !== model || selection.repo !== repo)) setSelection(null);
  const panel = useRef(null);
  const plot = useRef(null);
  const touch = useRef(null);
  const pressedChoice = useRef(null);

  const activate = (event) => {
    if (event.componentType !== "series" || viewport?.pinch || viewport?.rectangle || touch.current?.blocked) return;
    const matches = model.matches(event);
    if (matches.length > 1) {
      setSelection({ model, repo, matches });
    } else {
      setSelection(null);
      const href = matches.length && sampleUrl(repo, matches[0], jobs);
      if (href) window.open(href, "_blank", "noopener,noreferrer");
    }
  };
  return <div className="timing-plot" ref={plot} tabIndex={-1}
    onPointerDownCapture={(event) => {
      pressedChoice.current = null;
      if (event.pointerType === "mouse") touch.current = null;
    }}
    onPointerCancelCapture={() => { pressedChoice.current = null; }}
    onTouchStartCapture={({ touches }) => {
      const { clientX, clientY } = touches[0];
      touch.current = { clientX, clientY, blocked: touches.length !== 1 };
    }}
    onTouchMoveCapture={({ touches }) => {
      const start = touch.current;
      if (start && (touches.length !== 1 ||
        Math.hypot(touches[0].clientX - start.clientX, touches[0].clientY - start.clientY) > 5)) start.blocked = true;
    }}
    onTouchCancelCapture={() => { touch.current = { blocked: true }; }}
  >
    <div className="timing-canvas">
      <TimePlot {...props} height={height} stacked={stacked} option={option} yValues={model.values} count={model.count}
        events={repo ? { click: activate } : undefined} />
    </div>
    <Dialog.Root modal={false} open={selection?.repo === repo && selection?.model === model} onOpenChange={(open) => { if (!open) setSelection(null); }}>
      <Dialog.Content className="timing-selection" aria-describedby={undefined} ref={panel}
        onPointerDownCapture={(event) => { pressedChoice.current = event.target.closest("a"); }}
        onClickCapture={(event) => {
          const choice = event.target.closest("a");
          if (choice && event.detail > 0 && choice !== pressedChoice.current) event.preventDefault();
          pressedChoice.current = null;
        }}
        onInteractOutside={(event) => { if (plot.current?.contains(event.target)) event.preventDefault(); }}
        onOpenAutoFocus={(event) => { event.preventDefault(); panel.current?.focus({ preventScroll: true }); }}
        onCloseAutoFocus={(event) => { event.preventDefault(); plot.current?.focus({ preventScroll: true }); }}>
        <Dialog.Title className="sr-only">計測のリンク</Dialog.Title>
        <div className="timing-selection-head">
          <strong>{selection?.matches.length} 件の計測</strong>
          <Dialog.Close type="button" className="ghost" aria-label="計測のリンクを閉じる">×</Dialog.Close>
        </div>
        <ul>
          {selection?.matches.map((sample, index) => {
            const { os, status, runId, jobId, durationMs, at, taskId, mode } = sample;
            const description = [os, outcomes[status][0], validId(runId) && "Run " + runId, validId(jobId) && "Job " + jobId].filter(Boolean).join(" · ");
            const href = sampleUrl(repo, sample, jobs);
            return <li key={index}>
              <ActionsLink href={href}>{description}</ActionsLink>
              <small>{exactTime(at)} · {measureLabel} {asDuration(durationMs)}{durationMs >= 1000 && " (" + number(durationMs, " ms", 3) + ")"}{!href && " · リンクなし"}</small>
              {(taskId || mode) && <small>{[taskId, mode].filter(Boolean).join(" · ")}</small>}
            </li>;
          })}
        </ul>
      </Dialog.Content>
    </Dialog.Root>
  </div>;
}

function tip(heading, fields) {
  return '<div class="chart-tip timing-tip" role="status"><b>' + escapeHtml(heading) + "</b>" +
    fields.filter(([, value]) => value != null).map(([label, value]) =>
      "<div>" + escapeHtml(label) + "<span>" + escapeHtml(value) + "</span></div>").join("") + "</div>";
}

function scatter(groups, label, theme, hidden) {
  const legend = groups.flatMap(({ id, os, color, samples }) => {
    const byStatus = Object.fromEntries(Object.keys(outcomes).map((status) => [status, []]));
    for (const sample of samples) byStatus[sample.status].push(sample);
    return Object.entries(byStatus).filter(([, samples]) => samples.length).map(([status, samples]) => {
      const [result, outcomeColor, symbol] = outcomes[status];
      const name = os ? os + " " + result : result;
      return { id: id + ":" + status, name, symbol, color: theme.color(color ?? outcomeColor), samples };
    });
  });
  const visible = legend.filter(({ id }) => !hidden.includes(id));
  const rows = groups.flatMap(({ samples }) => samples);
  const visibleSamples = new Set(visible.flatMap(({ samples }) => samples));
  const visibleRows = rows.filter((sample) => visibleSamples.has(sample));
  const coincident = new Map();
  for (const sample of visibleRows) {
    const key = sample.at + ":" + sample.durationMs;
    if (!coincident.has(key)) coincident.set(key, []);
    coincident.get(key).push(sample);
  }
  const series = visible.map(({ id, name, symbol, color, samples }) => ({
    id, name, symbol, type: "scatter", symbolSize: 8,
    data: samples.map(({ at, durationMs }) => [at, durationMs]),
    itemStyle: { color, opacity: 1 },
  }));
  return {
    values: visibleRows.map(({ durationMs }) => durationMs),
    legend, series, rows,
    matches: ({ value: [at, ms] }) => coincident.get(at + ":" + ms) ?? [],
    tooltip: ({ value: [at, ms] }) => {
      const matches = coincident.get(at + ":" + ms);
      if (!matches?.length) return "";
      const heading = exactTime(at);
      const elapsed = asDuration(ms) + (ms >= 1000 ? " (" + number(ms, " ms", 3) + ")" : "");
      if (matches.length === 1) {
        const [{ os, status, taskId, runId, mode, jobId }] = matches;
        return tip(heading, [
          ["OS", os], [label, elapsed], ["結果", outcomes[status][0]],
          ["タスク", taskId], ["Run", runId], ["モード", mode], ["Job", jobId],
        ]);
      }
      const sharedRun = matches.every(({ runId }) => runId === matches[0].runId);
      return tip(heading, [
        [label, elapsed],
        ["Run", sharedRun ? matches[0].runId : null],
        ...matches.slice(0, 2).flatMap(({ os, status, taskId, runId, mode, jobId }) => [
          [os ?? "結果", outcomes[status][0]], ["Job", jobId], ["タスク", taskId],
          ["Run", sharedRun ? null : runId], ["モード", mode],
        ]),
        ["", matches.length > 2 ? matches.length + " 件 · 表で表示" : null],
      ]);
    },
  };
}

function heatCells({ samples, os }, buckets, theme, index, edges, bands) {
  const matches = new Map();
  let peak = 0;
  for (const sample of samples) {
    const band = edges.findLastIndex((edge) => edge <= sample.durationMs);
    const index = sample.bucket * bands.length + band;
    if (!matches.has(index)) matches.set(index, []);
    peak = Math.max(peak, matches.get(index).push(sample));
  }
  const positive = [];
  const zero = [];
  const rows = [];
  for (let i = 0; samples.length && i < buckets.length * bands.length; i++) {
    const n = matches.get(i)?.length ?? 0;
    const x = Math.floor(i / bands.length);
    const y = i % bands.length;
    (n ? positive : zero).push([x, y, n]);
    rows.push({ start: buckets[x].start, end: buckets[x].end, band: bands[y], n, os });
  }
  const axes = { xAxisIndex: index, yAxisIndex: index };
  return {
    peak, rows, matches,
    series: [
      { ...axes, type: "heatmap", data: positive, progressive: 2000 },
      { ...axes, type: "heatmap", data: zero, progressive: 2000, itemStyle: { color: theme.track } },
    ],
  };
}

function heatmap(groups, buckets, label, theme, setting) {
  const { edges, end, width } = timingBands(groups.flatMap(({ samples }) => samples.map(({ durationMs }) => durationMs)), setting);
  const bands = edges.map((low, index) => {
    const high = edges[index + 1] ?? end;
    return bandTime(low) + (high === Infinity ? " 以上" : " – < " + bandTime(high));
  });
  const ticks = edges.map((edge, index) => {
    const high = edges[index + 1] ?? end;
    if (width && high - edge > width) return "↕ " + bandTime(edge);
    return bandTime(edge) + (high === Infinity ? "+" : "");
  });
  const plots = groups.map((group, index) => heatCells(group, buckets, theme, index, edges, bands));
  const peak = Math.max(...plots.map((plot) => plot.peak));
  const low = theme.color("color-mix(in srgb, var(--chart-primary) 65%, var(--surface-container-lowest))");
  return {
    matches: ({ value: [x, y], seriesIndex }) => plots[Math.floor(seriesIndex / 2)].matches.get(x * bands.length + y) ?? [],
    peak, low, ticks, width, rows: plots.flatMap((plot) => plot.rows),
    series: plots.flatMap((plot) => plot.series),
    visualMap: { show: false, min: 1, max: Math.max(2, peak), dimension: 2, seriesIndex: plots.map((_, i) => i * 2), inRange: { color: [low, theme.primary] } },
    tooltip: ({ value: [x, y, n], seriesIndex }) => tip(label, [
      ["OS", groups[Math.floor(seriesIndex / 2)].os], ["開始", exactTime(buckets[x].start)],
      ["終了", exactTime(buckets[x].end)], ["所要時間帯", bands[y]], ["件数", number(n, " 件", 0)],
    ]),
  };
}

export default function TimingDistribution({ data, mode, metric, label, empty, jobOs, stepOutcome, repo }) {
  const theme = useChartTheme();
  const numeric = mode === "scatter";
  const jobs = Boolean(jobOs);
  const [hidden, setHidden] = useChartPref("executionTimingScatter:" + (jobs ? "jobs:" : "overall:") + metric, emptyHidden, isStringList);
  const [bandSetting, setBandSetting] = useChartPref("executionTimingBands:" + (jobs ? "jobs:" : "overall:") + metric, "auto", validBandWidth);
  const actionsRepo = (jobs || metric === "ci" || metric === "wait") && validRepo(repo) ? repo : null;
  const stacked = jobs && !numeric;
  const layout = stacked ? stackedLayouts[Object.keys(jobOs).length] : null;
  const title = (jobs ? "CI ジョブの" : "") + label + "の" + (numeric ? "散布図" : "ヒートマップ");
  const model = useMemo(() => {
    const samplesFor = (key) => data?.distribution?.[key] ?? [];
    const groups = jobOs ? Object.entries(jobOs).map(([id, { label: os, color }]) => ({
      id, os, color, samples: samplesFor(id + metric).map((sample) => ({ ...sample, os })),
    })) : [{ id: "overall", samples: samplesFor(metric) }];
    const count = groups.reduce((sum, { samples }) => sum + samples.length, 0);
    if (!count) return null;
    const { buckets, stepMs } = data;
    const from = buckets[0].start;
    const to = buckets.at(-1).end;
    const style = axisStyle(theme);
    const plot = numeric ? scatter(groups, label, theme, hidden) : heatmap(groups, buckets, label, theme, bandSetting);
    const timeLabels = { ...style.axisLabel, formatter: (value) => axisTime(Number(value), stepMs, to - from) };
    const base = baseOption(theme);
    const grid = { left: 8, right: 22, top: 16, bottom: 30, outerBoundsMode: "same" };
    const xAxis = {
      ...style, axisLabel: timeLabels,
      ...(numeric ? { type: "time", min: from, max: to } : { type: "category", data: buckets.map(({ start }) => start) }),
    };
    const yAxis = numeric
      ? { ...style, type: "value", min: 0, splitLine: { ...style.splitLine, show: true }, axisLabel: { ...style.axisLabel, formatter: asDuration } }
      : { ...style, type: "category", data: plot.ticks };
    return {
      ...plot,
      missing: groups.filter(({ samples }) => !samples.length).map(({ os }) => os),
      count: numeric ? Math.max(count, buckets.length) : buckets.length,
      option: {
        ...base,
        grid: stacked ? groups.map((_, i) => ({
          left: 66, right: 66, top: layout.tops[i], height: layout.ratio * 100 + "%", outerBoundsMode: "none",
        })) : grid,
        xAxis: stacked ? groups.map((_, i) => ({ ...xAxis, gridIndex: i, axisLabel: { ...timeLabels, show: i === groups.length - 1 } })) : xAxis,
        yAxis: stacked ? groups.map(({ os, samples }, i) => ({
          ...yAxis, gridIndex: i, name: os + (samples.length ? "" : " · 計測なし"),
          nameLocation: "end", nameGap: 8, nameTextStyle: { align: "left", color: style.axisLabel.color },
        })) : yAxis,
        visualMap: plot.visualMap,
        series: plot.series,
        tooltip: { ...base.tooltip, trigger: "item", formatter: plot.tooltip },
      },
    };
  }, [data, metric, numeric, label, theme, jobOs, stacked, layout, hidden, bandSetting]);

  const runColumn = { ...scatterColumns[4], format: (id) => <ActionsLink href={actionsRunUrl(actionsRepo, id)} label={"Run " + id}>{id ?? "—"}</ActionsLink> };
  const jobColumn = { key: "jobId", label: "Job", format: (id, sample) => <ActionsLink href={sampleUrl(actionsRepo, sample, true)} label={"Job " + id}>{id ?? "—"}</ActionsLink> };
  return (
    <ChartFrame id={(jobs ? "execution-timing-jobs-" : "execution-timing-") + mode} title={title} numeric={numeric} height={layout?.height} minHeight={!numeric && model ? Math.max(layout?.minHeight ?? 264, Math.ceil(model.ticks.length * tickHeight / (layout?.ratio ?? 1) + (layout ? 0 : 46))) : undefined}
      controls={!numeric && model && <label className="timing-band-control">
        所要時間の区切り
        <select value={bandSetting} onChange={(event) => setBandSetting(event.target.value)}>
          <option value="auto">自動{bandSetting === "auto" && " · " + number(model.width / 1000, " 秒", 3)}</option>
          {bandWidths.map((width) => <option value={width} key={width}>{number(Number(width) / 1000, " 秒", 0)}{bandSetting === width && model.width !== Number(width) &&
            " → " + number(model.width / 1000, " 秒", 3)}</option>)}
          <option value="legacy">従来</option>
        </select>
      </label>}
      empty={!model ? empty ?? label + "の計測はこの期間にありません。" : null}
      columns={numeric ? jobs ? [
        { key: "os", label: "OS" },
        { ...scatterColumns[0], label: "ワークフロー完了時刻" },
        { ...scatterColumns[1], label: label + " (ms)" },
        { ...scatterColumns[2], label: stepOutcome ? "ステップ結果" : "ジョブ結果" }, runColumn, jobColumn,
      ] : scatterColumns.map((column) => column.key === "runId" ? runColumn : column) : jobs ? [{ key: "os", label: "OS" }, ...heatColumns.map((column) =>
        column.key === "band" ? { ...column, label: label + "帯" } : column)] : heatColumns} rows={model?.rows} tablePageSize={100}
      definition={{ text: numeric ? `横軸は${jobs ? "ワークフローの" : ""}完了時刻、縦軸は所要時間です。点は個々の計測を表します。` : "選択した時間区間と所要時間帯ごとの計測件数です。縦軸は分:秒またはミリ秒で、帯の下限を示します。帯の下限を含み、上限は含みません。↕ は計測のない帯をまとめた範囲です。表示する帯が多い場合は区切りを広げます。" }}
      footer={model && <div className="timing-legend" aria-label={numeric ? "計測結果" : "計測件数の色の凡例"}>
        {actionsRepo && (!numeric || model.series.length > 0) && <span className="secondary">↗ {numeric ? "点" : "セル"}を選択して GitHub Actions を表示</span>}
        {numeric && model.missing.map((os) => <span key={os}>{os} · 計測なし</span>)}
        {numeric ? model.legend.map(({ id, name, symbol, color }) => (
          <button type="button" className="legend-toggle" key={id} aria-pressed={!hidden.includes(id)}
            onClick={() => setHidden(hidden.includes(id) ? hidden.filter((entry) => entry !== id) : [...hidden, id])}>
            <i aria-hidden="true" data-symbol={symbol} style={{ background: color }} />{name}
          </button>
        )) : <>
          <span><i style={{ background: theme.track }} />0 件</span>
          <span><i className="timing-gradient" style={{ background: model.peak === 1 ? model.low : `linear-gradient(90deg, ${model.low}, ${theme.primary})` }} />
            {model.peak > 1 && "1–"}{number(model.peak, " 件", 0)}
          </span>
        </>}
      </div>}
    >
      {({ height }) => model && (numeric && !model.series.length
        ? <p className="chart-summary timing-hidden" role="status" style={{ height }}>すべての系列が非表示です。凡例を選択すると再表示できます。</p>
        : <TimingPlot height={height} panelRatio={layout?.ratio} model={model} repo={actionsRepo} jobs={jobs} measureLabel={label}
        label={stacked ? title + " · " + model.option.yAxis.map(({ name }) => name).join(" / ") : title} title={title} yUnit=" ms" />)}
    </ChartFrame>
  );
}
