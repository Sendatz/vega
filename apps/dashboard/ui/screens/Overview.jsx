import { CardGrip, CardLayoutEditor, CardTitle, useCardLayout } from "../components/CardLayout.jsx";
import { ExecutionTiming } from "./ExecutionTiming.jsx";
import LiveFactory from "./LiveFactory.jsx";
import { automaticStep } from "./timing-period.js";
import { AlertTriangle, ArrowDownRight, ArrowUpRight, ChevronRight, CircleCheck, Hourglass, Play, RotateCcw } from "lucide-react";
import { useId } from "react";
import { useApp, useApi, rangeParams } from "../app-context.jsx";
import { duration, number, stageName, stageOrder, taskStageNames } from "../format.js";
import { rangeLabel } from "../TimeControls.jsx";
import { hrefFor, screenHref } from "../url-state.js";

const agingBands = [
  ["1時間未満", (m) => m < 60],
  ["1〜6時間", (m) => m >= 60 && m < 360],
  ["6〜24時間", (m) => m >= 360 && m < 1440],
  ["24時間以上", (m) => m >= 1440],
];
const compareNames = { previous: "前期間比", P7D: "1週間前比" };

function Funnel({ live, active, params }) {
  const byStage = new Map((live?.stages ?? []).map((s) => [s.stage, s]));
  const running = new Map();
  for (const row of active ?? []) if (row.activeRun) running.set(row.stage, (running.get(row.stage) ?? 0) + 1);
  return (
    <ol className="funnel" aria-label="工程別の件数">
      {stageOrder.map((stage) => {
        const entry = byStage.get(stage);
        const n = entry?.count ?? 0;
        const runs = running.get(stage) ?? 0;
        return (
          <li key={stage} className="funnel-stage" data-stage={stage}>
            <a href={screenHref("tasks", { view: stage }, params)}>
              <span className="funnel-name">
                <i style={{ background: `var(--stage-${stage})` }} aria-hidden="true" />
                {taskStageNames[stage]}
              </span>
              <span className="funnel-count">
                <strong>{n}</strong>
                {runs > 0 && (
                  <span className="run-indicator" title="実行中のエージェント">
                    <Play size={11} aria-hidden="true" /> 稼働中 {runs}
                  </span>
                )}
              </span>
              <span className="funnel-meta">
                {entry?.oldestMinutes != null ? "最長 " + duration(entry.oldestMinutes) : "最長 —"}
              </span>
            </a>
          </li>
        );
      })}
    </ol>
  );
}

function Aging({ active }) {
  const rows = (active ?? []).filter((r) => Number.isFinite(r.stageMinutes));
  const counts = agingBands.map(([label, test]) => [label, rows.filter((r) => test(r.stageMinutes)).length]);
  const summary = "仕掛かりの経過時間: " + counts.map(([label, n]) => label + " " + n + " 件").join("、");
  return (
    <div className="aging">
      <div className="aging-bar" role="img" aria-label={summary}>
        {counts.map(([label, n], i) => (n ? <span key={label} className={"seg b" + i} style={{ flexGrow: n }} title={label + " " + n + " 件"} aria-hidden="true">{n}</span> : null))}
      </div>
      <ul className="aging-legend" aria-hidden="true">
        {counts.map(([label, n], i) => (
          <li key={label}><i className={"b" + i} />{label} <b>{n}</b></li>
        ))}
      </ul>
    </div>
  );
}

function Longest({ live }) {
  const items = live?.attention.items.slice(0, 3) ?? [];
  if (!items.length) return null;
  return (
    <div className="longest-block">
      <CardTitle as="h3" grip={false} className="subhead" id="longest-heading">滞留が長い順 <small>上位 3 件</small></CardTitle>
      <ol className="top-stale" aria-labelledby="longest-heading">
        {items.map((item) => (
          <li key={item.id}>
            <a href={hrefFor({ task: item.id })}>
              <span className="title">{item.title}</span>
              <span className="meta">{stageName(item.stage)} · {duration(item.stageMinutes)}</span>
              <code>{item.id}</code>
            </a>
          </li>
        ))}
      </ol>
    </div>
  );
}

function Attention({ live, active, staleHours, params, slo }) {
  const rework = (active ?? []).filter((r) => r.failures > 0).length;
  const items = [];
  if ((live?.stale ?? 0) > 0) {
    items.push(["stale", Hourglass, staleHours + "時間以上の滞留", "同じ工程に留まっている未完了", live.stale, screenHref("tasks", { view: "stale" }, params)]);
  }
  if (rework > 0) {
    items.push(["rework", RotateCcw, "手戻りのある未完了", "レビューで差し戻された未完了", rework, screenHref("tasks", { view: "open", failed: "true" }, params)]);
  }
  if (slo?.remaining != null && (slo.remaining < 0 || slo.burnRate > 1)) {
    const over = slo.remaining < 0;
    items.push([
      "budget",
      AlertTriangle,
      over ? "CI のエラーバジェットを超過しています" : "CI のエラーバジェットの消費が速まっています",
      "直近" + slo.windowDays + "日で失敗 " + slo.failed + " 件（許容 " + slo.allowed + " 件）",
      over ? -slo.remaining : slo.failed,
      screenHref("tasks", { view: "ciFail", last: String(slo.windowDays * 1440), from: null, to: null }, params),
    ]);
  }
  return (
    <section className="attention-strip" aria-label="要確認">
      {items.length ? (
        <ul className="attention-list">
          {items.map(([key, Icon, label, hint, n, href]) => (
            <li key={key}>
              <a href={href} data-attention={key} className={"attention-item" + (n ? " hot" : "")}>
                <span className="attention-icon" aria-hidden="true"><Icon size={16} /></span>
                <span className="attention-copy">{label}<small>{hint}</small></span>
                <strong>{n}</strong>
                <ChevronRight size={16} className="chev" aria-hidden="true" />
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className="attention-calm"><CircleCheck size={16} aria-hidden="true" />要確認はありません</p>
      )}
    </section>
  );
}

function sparkPath(values) {
  const known = values.map((v, i) => [i, v]).filter(([, v]) => Number.isFinite(v));
  if (!known.length) return null;
  const lo = Math.min(...known.map(([, v]) => v));
  const hi = Math.max(...known.map(([, v]) => v));
  const x = (i) => (values.length > 1 ? (i * 100) / (values.length - 1) : 50);
  const y = (v) => (hi === lo ? 16 : 28 - ((v - lo) * 24) / (hi - lo));
  const points = known.map(([i, v]) => [x(i), y(v)]);
  const line = points.map(([px, py], i) => (i ? "L" : "M") + px.toFixed(2) + " " + py.toFixed(2)).join(" ");
  const area = line + " L" + points.at(-1)[0].toFixed(2) + " 32 L" + points[0][0].toFixed(2) + " 32 Z";
  return { line, area, end: points.at(-1) };
}

function Spark({ values, color }) {
  const id = "spark" + useId().replace(/[^\w-]/g, "");
  const path = sparkPath(values);
  if (!path) return <div className="spark empty" aria-hidden="true" />;
  return (
    <div className="spark" aria-hidden="true" style={{ "--spark": color }}>
      <svg viewBox="0 0 100 32" preserveAspectRatio="none">
        <defs>
          <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" style={{ stopColor: color, stopOpacity: 0.16 }} />
            <stop offset="1" style={{ stopColor: color, stopOpacity: 0 }} />
          </linearGradient>
        </defs>
        <path d={path.area} fill={`url(#${id})`} stroke="none" />
        <path d={path.line} fill="none" style={{ stroke: color }} strokeWidth="1.75" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      </svg>
      <i style={{ left: path.end[0] + "%", top: (path.end[1] / 32) * 100 + "%" }} />
    </div>
  );
}

const ciFailureRate = (c) => {
  const done = c ? c.success + c.failed : 0;
  return done ? (c.failed * 100) / done : null;
};

const worsened = (current, previous, lowerIsBetter) => {
  if (current == null || previous == null) return false;
  const diff = Number((current - previous).toFixed(1));
  return lowerIsBetter ? diff > 0 : diff < 0;
};

function Delta({ current, previous, unit, lowerIsBetter = false, format, cmp }) {
  const name = compareNames[cmp];
  if (current == null || previous == null) return <span className="delta neutral">{name}: データなし</span>;
  const diff = Number((current - previous).toFixed(1));
  if (diff === 0) return <span className="delta neutral">{name} 変化なし</span>;
  const good = lowerIsBetter ? diff < 0 : diff > 0;
  const Icon = diff > 0 ? ArrowUpRight : ArrowDownRight;
  return (
    <span className={"delta " + (good ? "good" : "bad")}>
      <Icon size={14} aria-hidden="true" />
      <span>{name} {(diff > 0 ? "+" : "") + (format ? format(diff) : number(diff, unit))}</span>
      <small>前回 {format ? format(previous) : number(previous, unit)}</small>
    </span>
  );
}

function Kpi({ ready, id, name, href, value, unit, sub, delta, spark, color }) {
  return (
    <div className="kpi-placement" data-kpi={id}>
      <a className="kpi card" href={ready ? href : undefined} aria-busy={!ready}>
        <CardTitle className="kpi-name" grip={false}>{name}<ChevronRight size={16} className="chev" aria-hidden="true" /></CardTitle>
        <span className="kpi-value"><strong>{ready ? value : "—"}</strong>{ready && unit && <> <span className="kpi-unit">{unit}</span></>}</span>
        <span className="kpi-sub">{ready && sub}</span>
        {ready && delta}
        <Spark values={spark} color={color} />
      </a>
      <CardGrip />
    </div>
  );
}

function useComparison(data, cmp) {
  const shifted = data && cmp === "P7D"
    ? { from: String(Date.parse(data.range.from) - 7 * 86_400_000), to: String(Date.parse(data.range.to) - 7 * 86_400_000) }
    : null;
  const weekAgo = useApi("/api/overview", shifted ?? {}, { enabled: Boolean(shifted) });
  if (!data || cmp === "none") return { previous: null, previousCi: null };
  if (cmp === "P7D") return { previous: weekAgo.current?.current ?? null, previousCi: weekAgo.current?.ci ?? null };
  return { previous: data.previous, previousCi: data.previousCi ?? null };
}

function splitDuration(minutes) {
  const text = duration(minutes);
  const match = /^([\d.,]+)\s*(.*)$/.exec(text);
  return match ? [match[1], match[2]] : [text, ""];
}

export default function Overview({ overview }) {
  const app = useApp();
  const data = overview.data;
  const staleMinutes = app.metrics.staleHours * 60;
  const live = useApi("/api/v2/live", { staleMinutes });
  const active = useApi("/api/v2/tasks", { active: "true", limit: "500" });
  const series = useApi("/api/v2/series", {
    ...rangeParams(app.range),
    step: app.step,
    tzOffsetMin: app.tz,
    measures: "throughput,cycle.p50,firstPass,ci.successRate",
  });
  const dist = useApi("/api/v2/distribution", { ...rangeParams(app.range), measure: "cycle" });
  const slo = useApi("/api/v2/slo", { windowDays: app.metrics.sloWindowDays, target: app.metrics.sloTarget });
  const { previous, previousCi } = useComparison(overview.current, app.cmp);
  const head = (
    <header className="screen-head overview-head sr-only">
      <h1>概要</h1>
    </header>
  );
  const layout = useCardLayout("overview", {
    live: { title: "現在", cards: {
      pipeline: "工程別の件数",
      ...(live.data?.attention.items.length ? { aging: "滞留が長い順" } : {}),
      factory: "ライブファクトリー",
    } },
    period: { title: "選択期間", cards: {
      throughput: "スループット", ci: "マージ後 CI 失敗率", cycle: "サイクルタイム P50",
      firstpass: "初回レビュー合格率", timing: "実行時間",
    } },
  });
  if (!data) return <div className="screen overview">{head}<div className="panel" aria-busy="true"><div className="loading"><div /><div /><div /></div></div></div>;
  const find = (measure) => series.current?.series.find((s) => s.measure === measure)?.values ?? [];
  const spanDays = (Date.parse(data.range.to) - Date.parse(data.range.from)) / 86_400_000;
  const perDay = spanDays > 0 ? data.current.merged / spanDays : null;
  const ci = data.ci;
  const ciDone = ci ? ci.success + ci.failed : 0;
  const ciFailRate = ciFailureRate(ci);
  const prevCiFailRate = ciFailureRate(previousCi);
  const q = dist.current?.quantiles;
  const rate = (list) => list.map((v) => (v == null ? null : 100 - v));
  const firstFail = data.current.firstTotal - data.current.firstPassed;
  const [cycleValue, cycleUnit] = splitDuration(q?.p50 ?? data.current.cycle);
  const total = live.data ? live.data.active : null;
  const comparing = app.cmp !== "none";
  const cycleWorsened = comparing && worsened(data.current.cycle, previous?.cycle, true);
  const periodReady = overview.fresh;
  return (
    <div className="screen overview">
      {head}
      <Attention live={live.data} active={active.data?.items} staleHours={app.metrics.staleHours} params={app.params} slo={slo.data} />
      <section className="band live-band" aria-labelledby="live-heading">
        <div className="band-head">
          <h2 id="live-heading">現在</h2>
          {total != null && (
            <span className="band-total">未完了 <b>{total}</b> 件 · 稼働中 <b>{live.data.activeRun}</b> 件</span>
          )}
        </div>
        <div className="live-board">
          {layout.cards("live", {
            pipeline: <div className="pipeline-panel panel">
              <div className="pipeline-move"><CardTitle>工程別の件数</CardTitle></div>
              <Funnel live={live.data} active={active.data?.items} params={app.params} />
              {active.data?.items.length ? <div className="aging-inline"><Aging active={active.data.items} /></div> : null}
            </div>,
            aging: <aside className="aging-panel panel" aria-label="滞留が長い順">
              <CardGrip />
              <Longest live={live.data} />
            </aside>,
            factory: <LiveFactory staleMinutes={staleMinutes} />,
          })}
        </div>
      </section>
      <section className="band period-band" aria-labelledby="period-heading">
        <div className="band-head">
          <h2 id="period-heading">{rangeLabel(app.range)}</h2>
          <CardLayoutEditor layout={layout} />
        </div>
        <div className="kpi-grid">
          {layout.cards("period", {
            throughput: <Kpi
              ready={periodReady}
              id="throughput"
              name="スループット"
              href={screenHref("tasks", { view: "merged" }, app.params)}
              value={number(data.current.merged)}
              unit="件"
              sub={perDay == null ? "—" : "1日換算 " + number(perDay, " 件") + " · 目標 " + app.metrics.targetPerDay + " 件/日"}
              delta={comparing ? <Delta cmp={app.cmp} current={data.current.merged} previous={previous?.merged} unit=" 件" /> : null}
              spark={find("throughput")}
              color="var(--chart-primary)"
            />,
            ci: <Kpi
              ready={periodReady}
              id="ci"
              name="マージ後 CI 失敗率"
              href={screenHref("tasks", { view: "ciFail" }, app.params)}
              value={ciFailRate == null ? "—" : number(ciFailRate, "", 1)}
              unit={ciFailRate == null ? "" : "%"}
              sub={ciDone ? ci.failed + " / " + ciDone + " 件が失敗" + (ci.pending ? " · 保留 " + ci.pending : "") : "判定済みの CI がありません"}
              delta={comparing ? <Delta cmp={app.cmp} current={ciFailRate} previous={prevCiFailRate} lowerIsBetter unit=" pt" /> : null}
              spark={rate(find("ci.successRate"))}
              color="var(--chart-primary)"
            />,
            cycle: <Kpi
              ready={periodReady}
              id="cycle"
              name="サイクルタイム P50"
              href={cycleWorsened
                ? screenHref("tasks", { view: "merged", sort: "minutes:desc" }, app.params)
                : screenHref("analytics", { section: "flow" }, app.params)}
              value={cycleValue}
              unit={cycleUnit}
              sub={"P95 " + duration(q?.p95) + " · " + (dist.current?.n ?? "—") + " 件"}
              delta={comparing ? <Delta cmp={app.cmp} current={data.current.cycle} previous={previous?.cycle} lowerIsBetter format={duration} /> : null}
              spark={find("cycle.p50")}
              color="var(--chart-primary)"
            />,
            firstpass: <Kpi
              ready={periodReady}
              id="firstpass"
              name="初回レビュー合格率"
              href={screenHref("tasks", { target: "attempts", first: "true", passed: "false" }, app.params)}
              value={data.current.firstPass == null ? "—" : number(data.current.firstPass, "", 1)}
              unit={data.current.firstPass == null ? "" : "%"}
              sub={data.current.firstPassed + " / " + data.current.firstTotal + " 件が初回合格 · 不合格 " + firstFail + " 件"}
              delta={comparing ? <Delta cmp={app.cmp} current={data.current.firstPass} previous={previous?.firstPass} unit=" pt" /> : null}
              spark={find("firstPass")}
              color="var(--chart-primary)"
            />,
            timing: <ExecutionTiming
              query={{ ...rangeParams(app.range), step: automaticStep(app.range, app.step), tzOffsetMin: app.tz }}
              repo={data.repo ?? app.meta?.repo}
              overviewHref={screenHref("analytics", { section: "timing" }, app.params)}
            />,
          })}
        </div>
      </section>
    </div>
  );
}
