import { useLoadingHeight } from "../use-loading-height.js";
import { CardLayoutEditor, CardTitle, useCardLayout } from "../components/CardLayout.jsx";
import { ExecutionTiming } from "./ExecutionTiming.jsx";
import { EconomicsSection } from "./EconomicsSection.jsx";
import { EvolutionSection } from "./EvolutionSection.jsx";
import { ReposCompareSection } from "./ReposCompareSection.jsx";
import { automaticStep } from "./timing-period.js";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronRight } from "lucide-react";
import { useApp, useApi, rangeParams } from "../app-context.jsx";
import { useAllTasks } from "../data.js";
import { duration, number, pct, stageName } from "../format.js";
import { Badge, Panel, Segmented } from "../primitives.jsx";
import { isBoolean, useChartPref } from "../use-chart-pref.js";
import { getObjectPref, setPref } from "../prefs.js";
import { navigate, screenHref, sections, zoomStack } from "../url-state.js";
import ScrollableTable from "../components/ScrollableTable.jsx";
import ChartFrame from "../charts/ChartFrame.jsx";
import TimeChart, { annotationName, comparisonCue } from "../charts/TimeChart.jsx";
import { CfdPanel, CycleTimePanel, DwellPanel } from "../charts/panels.jsx";
import { ChartSyncProvider } from "../charts/sync.jsx";
import { useChartTheme } from "../charts/theme.js";

const stopReasonNames = {
  "retry-limit-reached": "再試行上限",
  "high-risk": "高リスク停止",
  "cannot-reproduce": "再現不可",
  "user-requested-stop": "手動停止",
};
const DAY = 86_400_000;

function Section({ id, title, children, open, onToggle }) {
  return (
    <section className="analytics-section" id={"section-" + id} data-section={id}>
      <h2>
        <button type="button" aria-expanded={open} aria-controls={"body-" + id} onClick={onToggle}>
          {open ? <ChevronDown size={18} aria-hidden="true" /> : <ChevronRight size={18} aria-hidden="true" />}
          {title}
        </button>
      </h2>
      <div id={"body-" + id} hidden={!open} className="section-body">{open && children}</div>
    </section>
  );
}

const rollingOptions = [
  ["none", "なし"],
  ["rolling:1h", "1時間"],
  ["rolling:6h", "6時間"],
  ["rolling:1d", "1日"],
  ["rolling:1w", "1週"],
];

const rollingMs = { m: 60_000, h: 3_600_000, d: DAY, w: 7 * DAY };

function rollingAverage(rolled, rolling, stepMs) {
  const match = /^rolling:(\d+)([mhdw])$/.exec(rolling);
  const values = rolled?.series?.[0]?.values;
  if (!match || !values || !stepMs) return null;
  const window = Math.max(1, Math.round((Number(match[1]) * rollingMs[match[2]]) / stepMs));
  return values.map((v, i) => (v == null ? null : Number((v / Math.min(window, i + 1)).toFixed(2))));
}

function ThroughputPanel({ base }) {
  const app = useApp();
  const [rolling, setRolling] = useChartPref("rolling", "none", (value) => rollingOptions.some(([option]) => option === value));
  const rolled = useApi("/api/v2/series", { ...base, measures: "throughput", transform: rolling }, { enabled: rolling !== "none" });
  const { current: data } = useApi("/api/v2/series", { ...base, measures: "throughput" });
  const s = data?.series?.[0];
  const stepMs = data?.stepMs ?? 0;
  const pace = stepMs ? (app.metrics.targetPerDay * stepMs) / DAY : null;
  const average = useMemo(
    () => (rolling !== "none" && rolled.current?.stepMs === stepMs ? rollingAverage(rolled.current, rolling, stepMs) : null),
    [rolled.current, rolling, stepMs],
  );
  const windowLabel = rollingOptions.find(([v]) => v === rolling)?.[1];
  const series = useMemo(
    () => [
      { id: "throughput", label: "マージ数", color: "var(--chart-primary)", values: s?.values ?? [], n: s?.n ?? [], compare: data?.compare?.series?.[0] },
      ...(average ? [{ id: "rolling", label: "移動平均（" + windowLabel + "）", color: "var(--chart-reference)", values: average, n: [], line: true }] : []),
    ],
    [data, average, windowLabel],
  );
  return (
    <TimeChart
      id="throughput"
      title="スループット"
      definition={{ metric: "throughput", text: "区間ごとにマージされたタスク数。破線は目標ペースです。", formula: "目標: 1日 " + app.metrics.targetPerDay + " 件。移動平均は選んだ窓の 1 区間あたりの平均です。" }}
      data={data}
      series={series}
      kind="bar"
      unit="件"
      referenceY={pace && pace >= 2 ? { value: pace, label: "目標 " + number(pace, " 件/区間"), short: "目標 " + number(pace) } : null}
      controls={
        <label className="ctl">
          <span>移動窓</span>
          <select aria-label="移動窓" value={rolling} onChange={(e) => setRolling(e.target.value)}>
            {rollingOptions.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </label>
      }
    />
  );
}

function GateBreakdown({ rows }) {
  const failing = rows.filter((r) => r.active && r.currentGate);
  const buckets = [
    ["implementation", "実装起因", "var(--status-negative)"],
    ["infrastructure", "インフラ起因", "var(--status-warning)"],
    ["unknown", "原因未分類", "var(--ink-tertiary)"],
  ].map(([key, label, color]) => ({
    key, label, color,
    n: failing.filter((r) => (key === "unknown" ? !r.gateLabels?.length : r.gateLabels?.includes(key))).length,
  }));
  const max = Math.max(1, ...buckets.map((b) => b.n));
  const total = buckets.reduce((sum, b) => sum + b.n, 0);
  return (
    <ChartFrame
      id="gate-failures"
      title="ゲート失敗の内訳"
      definition={{ text: "現在チェックに失敗している未完了タスクを、原因ごとに分類した件数です。" }}
      columns={[{ key: "label", label: "原因" }, { key: "n", label: "件数", num: true }]}
      rows={buckets}
      height="auto"
      empty={total ? null : "現在チェックに失敗している未完了タスクはありません。"}
    >
      {() => (
        <ul className="hbars" aria-label="ゲート失敗の内訳">
          {buckets.map((b) => (
            <li key={b.key}><span>{b.label}</span><span className="hbar"><b style={{ width: (b.n / max) * 100 + "%", background: b.color }} /></span><strong>{b.n}</strong></li>
          ))}
        </ul>
      )}
    </ChartFrame>
  );
}

function StopReasons({ events }) {
  const reasons = new Map();
  for (const e of events.filter((e) => e.kind === "stop")) {
    const name = stopReasonNames[e.reason] ?? e.reason ?? "不明";
    reasons.set(name, (reasons.get(name) ?? 0) + 1);
  }
  const rows = [...reasons].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n);
  const max = Math.max(1, ...rows.map((r) => r.n));
  return (
    <ChartFrame id="stop-reasons" title="停止の理由" definition={{ metric: "stops", text: "選択期間に停止したタスクの理由別件数。" }} columns={[{ key: "reason", label: "理由" }, { key: "n", label: "件数", num: true }]} rows={rows} height="auto" empty={!rows.length ? "この期間に停止したタスクはありません。" : null}>
      {() => (
        <ul className="hbars" aria-label="停止の理由">
          {rows.map((r) => <li key={r.reason}><span>{r.reason}</span><span className="hbar"><b style={{ width: (r.n / max) * 100 + "%", background: "var(--chart-neutral)" }} /></span><strong>{r.n}</strong></li>)}
        </ul>
      )}
    </ChartFrame>
  );
}

function SloCard({ slo }) {
  if (!slo) return <Panel title={<CardTitle>SLO エラーバジェット</CardTitle>}><div className="loading"><div /></div></Panel>;
  const used = slo.allowed ? Math.min(100, (slo.failed / slo.allowed) * 100) : slo.failed ? 100 : 0;
  const tone = slo.remaining == null ? "neutral" : slo.remaining < 0 ? "bad" : slo.burnRate > 1 ? "warn" : "good";
  return (
    <Panel title={<CardTitle>SLO エラーバジェット</CardTitle>} className="slo-card" data-slo>
      <div className="slo-main">
        <strong>{slo.remaining == null ? "—" : Math.abs(slo.remaining)}</strong>
        <span>{slo.remaining != null && slo.remaining < 0 ? "件超過" : "件残り"} · 許容 {slo.allowed ?? "—"} 件</span>
        <Badge tone={tone}>{slo.remaining == null ? "判定なし" : slo.remaining < 0 ? "予算超過" : slo.burnRate > 1 ? "消費が速い" : "予算内"}</Badge>
      </div>
      <div className="burn" role="progressbar" aria-label="エラーバジェットの消費" aria-valuenow={Math.round(used)} aria-valuemin={0} aria-valuemax={100}>
        <b className={tone} style={{ width: used + "%" }} />
      </div>
      <dl className="slo-facts">
        <div><dt>目標</dt><dd>{slo.target}%</dd></div>
        <div><dt>成功率</dt><dd>{pct(slo.successRate)}</dd></div>
        <div><dt>失敗 / 判定済み</dt><dd>{slo.failed} / {slo.completed}</dd></div>
        <div><dt>バーンレート</dt><dd>{slo.burnRate == null ? "—" : slo.burnRate + "x"}</dd></div>
      </dl>
      <p className="note">表示期間とは独立した直近 {slo.windowDays} 日の固定窓です。設定で変更できます。</p>
    </Panel>
  );
}

function SloBanner({ slo, windowDays }) {
  if (!slo || slo.remaining == null || (slo.remaining >= 0 && !(slo.burnRate > 1))) return null;
  const over = slo.remaining < 0;
  return (
    <div className={"banner slo-banner" + (over ? " bad" : "")} role="alert" data-slo-banner>
      <AlertTriangle size={18} aria-hidden="true" />
      <span>
        <strong>{over ? "CI のエラーバジェットを超過しています" : "CI のエラーバジェットの消費が速まっています"}</strong>{" "}
        直近{slo.windowDays}日で失敗 {slo.failed} 件（許容 {slo.allowed} 件{over ? "を " + -slo.remaining + " 件超過" : "、残り " + slo.remaining + " 件"}）
      </span>
      <a className="link" href={screenHref("tasks", { view: "ciFail", last: String(windowDays * 1440), from: null, to: null })}>失敗した CI のタスクを開く</a>
    </div>
  );
}

function GroupCompare({ base, layout }) {
  const [by, setBy] = useChartPref("groupBy", "model", (value) => ["model", "kind", "owner"].includes(value));
  const series = useApi("/api/v2/series", { ...base, measures: "throughput,cycle.p50", by, compare: "none" });
  const dist = useApi("/api/v2/distribution", { ...rangeParams(base.minutes ? { minutes: Number(base.minutes) } : { from: base.from, to: base.to }), measure: "cycle", by });
  const { dark } = useChartTheme();
  const data = series.current;
  const groups = dist.current?.groups ?? [];
  const grouped = (measure) => (data?.series ?? []).filter((s) => s.measure === measure && s.by != null);
  const throughput = grouped("throughput");
  const cycle = grouped("cycle.p50");
  const mergeKeys = throughput.map((s) => String(s.by)).sort();
  const cycleKeys = cycle.map((s) => String(s.by)).sort();
  const shared = mergeKeys.filter((key) => cycleKeys.includes(key));
  const slots = new Map(shared.map((key, i) => [key, i]));
  for (const keys of [mergeKeys, cycleKeys]) {
    keys.filter((key) => !shared.includes(key)).forEach((key, i) => slots.set(key, shared.length + i));
  }
  const cues = new Map([...slots].map(([key, slot]) => [key, comparisonCue(slot, dark)]));
  const pick = (list, mergeCount = false) => list.map((s) => ({
    id: String(s.by), label: String(s.by), cue: cues.get(String(s.by)), values: s.values, n: s.n, mergeCount,
  }));
  const maxP95 = Math.max(1, ...groups.map((g) => g.quantiles.p95 ?? 0));
  return (
    <div className="compare-grid">
      <div className="compare-controls">
        <Segmented label="分類軸" value={by} options={[["model", "モデル"], ["kind", "種類"], ["owner", "担当"]]} onChange={setBy} />
      </div>
      {layout.cards("compare", {
        throughput: <div className="chart-lead">
          <TimeChart id={"group-throughput-" + by} title="グループ別スループット" definition={{ metric: "throughput", text: "選択した軸ごとのマージ数。上位 7 グループとその他に分けます。" }} data={data} series={pick(throughput, true)} kind="line" unit="件" />
        </div>,
        cycle: <TimeChart id={"group-cycle-" + by} title="グループ別サイクルタイム P50" definition={{ metric: "cycle.p50", text: "選択した軸ごとのサイクルタイム中央値。" }} data={data} series={pick(cycle)} kind="line" axis="duration" format={(v) => duration(v)} />,
        table: <ChartFrame
          id={"group-table-" + by}
          title="グループ別の比較"
          definition={{ text: "選択期間にマージされたタスクをグループごとに集計しました。" }}
          columns={[{ key: "by", label: "グループ" }, { key: "n", label: "n", num: true }, { key: "p50", label: "P50（分）", num: true }, { key: "p95", label: "P95（分）", num: true }]}
          rows={groups.map((g) => ({ by: g.by, n: g.n, p50: g.quantiles.p50, p95: g.quantiles.p95 }))}
          height={Math.max(120, groups.length * 36 + 40)}
          empty={dist.current && !groups.length ? "比較できるグループがありません。" : null}
        >
          {() => (
            <ScrollableTable>
              <table className="data-table compact group-table" aria-label="グループ別の比較">
                <thead><tr><th>グループ</th><th className="num">n</th><th className="num">P50</th><th>P95</th></tr></thead>
                <tbody>
                  {groups.map((g) => (
                    <tr key={g.by}>
                      <td><i className="dot" style={{ color: cues.get(String(g.by))?.color ?? "var(--chart-axis)" }} />{g.by}</td>
                      <td className="num">{g.n}</td>
                      <td className="num">{duration(g.quantiles.p50)}</td>
                      <td><span className="hbar slim"><b style={{ width: ((g.quantiles.p95 ?? 0) / maxP95) * 100 + "%", color: cues.get(String(g.by))?.color ?? "var(--chart-axis)" }} /></span> {duration(g.quantiles.p95)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollableTable>
          )}
        </ChartFrame>,
      })}
    </div>
  );
}

function scrollToSection(id) {
  requestAnimationFrame(() => document.getElementById("section-" + id)?.scrollIntoView({ block: "start" }));
}

function useVisibleSection(open) {
  const [visible, setVisible] = useState("flow");
  useEffect(() => {
    let frame = 0;
    const measure = () => {
      frame = 0;
      const nav = document.querySelector(".analytics-nav");
      const offset = (nav ? nav.getBoundingClientRect().bottom : 148) + 144;
      let current = Object.keys(sections)[0];
      for (const key of Object.keys(sections)) {
        const section = document.getElementById("section-" + key);
        if (section && section.getBoundingClientRect().top <= offset) current = key;
      }
      setVisible((previous) => (previous === current ? previous : current));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [open]);
  return visible;
}

const cardGroups = {
  flow: { title: sections.flow, cards: {
    throughput: "スループット", cycle: "サイクルタイム分布", dwell: "工程別の滞在時間", cfd: "累積フロー図",
  } },
  quality: { title: sections.quality, cards: {
    firstPass: "初回レビュー合格率", outcomes: "手戻りと停止", stops: "停止の理由", gates: "ゲート失敗の内訳",
  } },
  ci: { title: sections.ci, cards: {
    timing: "実行時間", success: "main CI 成功率", slo: "SLO エラーバジェット",
  } },
  compare: { title: sections.compare, cards: {
    throughput: "グループ別スループット", cycle: "グループ別サイクルタイム P50", table: "グループ別の比較",
  } },
  economics: { title: sections.economics, cards: {
    models: "モデル別の原価と成功単価", interventions: "人間の介入", regressions: "7日・30日コホート回帰", causes: "再発原因 ID",
  } },
  evolution: { title: sections.evolution, cards: {
    pyramid: "逆ピラミッド防御層帰属", recurring: "再発修正と推奨防御層", backtests: "検出器バックテストと誤検知", fixes: "構造的修正の定着",
  } },
  repos: { title: sections.repos, cards: { table: "リポジトリ別の比較" } },
};

export default function Analytics({ overview }) {
  const layout = useCardLayout("analytics", cardGroups);
  const app = useApp();
  const [open, setOpen] = useState(() => {
    const saved = getObjectPref("analyticsSections");
    return Object.fromEntries(Object.keys(sections).map((key) =>
      [key, isBoolean(saved[key]) ? saved[key] : !["compare", "repos"].includes(key)]));
  });
  const focus = app.params.get("section");
  const focusedSection = focus === "timing" ? "ci" : focus;
  const pendingScroll = useRef(null);
  const lastFocus = useRef(null);
  useLayoutEffect(() => {
    if (!focus || !Object.hasOwn(sections, focusedSection)) {
      pendingScroll.current = null;
      lastFocus.current = focus;
      return;
    }
    if (lastFocus.current !== focus) {
      lastFocus.current = focus;
      pendingScroll.current = focus === "timing" ? null : focus;
      if (!open[focusedSection]) {
        setOpen((current) => (current[focusedSection] ? current : { ...current, [focusedSection]: true }));
        return;
      }
    }
    if (focus !== "timing" && pendingScroll.current === focus && open[focusedSection] &&
        document.getElementById("section-" + focus)?.querySelector(".chart-frame")) {
      pendingScroll.current = null;
      scrollToSection(focus);
    }
  }, [focus, focusedSection, open]);
  useLayoutEffect(() => {
    if (focus !== "timing" || !open.ci) return;
    const target = document.getElementById("section-timing");
    const nav = document.querySelector(".analytics-nav");
    const screen = target.closest(".analytics");
    const align = () => {
      const stickyBottom = parseFloat(getComputedStyle(nav).top) + nav.offsetHeight;
      window.scrollBy(0, target.getBoundingClientRect().top - stickyBottom - 12);
    };
    const observer = new ResizeObserver(align);
    observer.observe(screen);
    observer.observe(nav);
    const input = new AbortController();
    const stop = () => {
      observer.disconnect();
      input.abort();
    };
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"])
      window.addEventListener(type, stop, { passive: true, signal: input.signal });
    align();
    return stop;
  }, [focus, open.ci]);
  const toggle = (key) => {
    const next = { ...open, [key]: !open[key] };
    setOpen(next);
    setPref("analyticsSections", next);
  };
  const [annotate, setAnnotate] = useChartPref("annotations", false, isBoolean);
  const visibleSection = useVisibleSection(open);
  const base = useMemo(
    () => ({ ...rangeParams(app.range), step: automaticStep(app.range, app.step), tzOffsetMin: app.tz }),
    [app.range, app.step, app.tz],
  );
  const cmpParam = app.cmp === "none" ? {} : { compare: app.cmp };
  const main = useApi("/api/v2/series", { ...base, ...cmpParam, measures: "throughput,cycle.p50,firstPass,ci.successRate,rework,stops" });
  const flow = useApi("/api/v2/flow", { ...base, statusSeries: 1 });
  const flowError = flow.status === "error";
  const flowSize = useLoadingHeight(!flow.fresh && flow.loading);
  const flowData = flow.fresh && !flowError ? flow.data : null;
  const dist = useApi("/api/v2/distribution", { ...rangeParams(app.range), measure: "cycle" });
  const events = useApi("/api/v2/events", { ...rangeParams(app.range), kinds: "ci,stop,policy" });
  const slo = useApi("/api/v2/slo", { windowDays: app.metrics.sloWindowDays, target: app.metrics.sloTarget });
  const economics = useApi("/api/v2/economics", rangeParams(app.range), { enabled: open.economics });
  const evolution = useApi("/api/v2/evolution", rangeParams(app.range), { enabled: open.evolution });
  const tasks = useAllTasks("tasks");
  const size = useLoadingHeight([main, flow, dist, events, overview].some((result) => !result.fresh && result.loading));
  const data = main.current;
  const pickSeries = (measure, extra) => {
    const s = data?.series.find((x) => x.measure === measure && x.by == null);
    const c = data?.compare?.series.find((x) => x.measure === measure && x.by == null);
    return { values: s?.values ?? [], n: s?.n ?? [], compare: c && app.cmp !== "none" ? c : undefined, ...extra };
  };
  const firstPass = useMemo(() => [{ id: "firstPass", label: "初回合格率", color: "var(--chart-primary)", rate: true, ...pickSeries("firstPass") }], [data, app.cmp]);
  const ciRate = useMemo(() => [{ id: "ci", label: "CI 成功率", color: "var(--chart-primary)", rate: true, ...pickSeries("ci.successRate") }], [data, app.cmp]);
  const outcomes = useMemo(
    () => [
      { id: "merged", label: "マージ", color: "var(--chart-primary)", ...pickSeries("throughput") },
      { id: "stops", label: "停止", color: "var(--chart-neutral)", ...pickSeries("stops") },
      { id: "rework", label: "手戻り", color: "var(--chart-previous)", ...pickSeries("rework") },
    ],
    [data, app.cmp],
  );
  const flowSeries = useMemo(
    () => ({
      wip: [{ id: "wip", label: "仕掛かり", color: "var(--chart-primary)", values: flowData?.wip ?? [], n: [] }],
      flow: [
        { id: "arrivals", label: "到着", color: "var(--chart-neutral)", values: flowData?.arrivals ?? [], n: [] },
        { id: "departures", label: "完了", color: "var(--chart-primary)", values: flowData?.departures ?? [], n: [] },
      ],
    }),
    [flowData],
  );
  const annotations = useMemo(() => ({ enabled: annotate, events: events.current?.events ?? [] }), [annotate, events.current]);
  const win = useMemo(() => data?.range ?? { from: Date.now() - DAY, to: Date.now() }, [data]);
  const buckets = useMemo(() => data?.buckets ?? [{ start: win.from, end: win.to }], [data, win]);
  const throughputBase = useMemo(() => ({ ...base, ...cmpParam }), [base, app.cmp]);
  const rows = overview.current?.explore.rows ?? [];
  return (
    <ChartSyncProvider annotations={annotations}>
      <div {...size} className="screen analytics" aria-busy={main.loading}>
        <header className="screen-head analytics-head sr-only">
          <h1>分析</h1>
        </header>
        <nav className="analytics-nav" aria-label="分析セクション">
          {Object.entries(sections).map(([key, label]) => (
            <a
              key={key}
              href={screenHref("analytics", { section: key }, app.params)}
              aria-current={visibleSection === key ? "location" : undefined}
              onClick={(event) => {
                if (event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
                event.preventDefault();
                if (focus === key) {
                  if (open[key]) {
                    scrollToSection(key);
                  } else {
                    pendingScroll.current = key;
                    setOpen((current) => (current[key] ? current : { ...current, [key]: true }));
                  }
                } else {
                  navigate({ section: key }, { zoom: zoomStack() });
                }
              }}
            >
              {label}
            </a>
          ))}
          <CardLayoutEditor layout={layout} />
        </nav>
        <SloBanner slo={slo.data} windowDays={app.metrics.sloWindowDays} />
        <Section id="flow" title={sections.flow} open={open.flow} onToggle={() => toggle("flow")}>
          <div {...flowSize} className="chart-grid">
            {layout.cards("flow", {
              throughput: <div className="chart-lead"><ThroughputPanel base={throughputBase} /></div>,
              cycle: <CycleTimePanel tasks={tasks.items} dist={dist.current} range={win} buckets={buckets} />,
              dwell: <DwellPanel flow={flowData} />,
              cfd: <CfdPanel flow={flowData} flowSeries={flowSeries} error={flowError} />,
            })}
          </div>
        </Section>
        <Section id="quality" title={sections.quality} open={open.quality} onToggle={() => toggle("quality")}>
          <div className="chart-grid">
            {layout.cards("quality", {
              firstPass: <div className="chart-lead">
                <TimeChart id="first-pass" title="初回レビュー合格率" definition={{ metric: "firstPass", text: "最初のレビュー試行で合格した割合。ツールチップに区間ごとの母数 n を表示します。" }} data={data} series={firstPass} kind="line" unit="%" domain={[0, 100]} format={(v) => number(v, "%", 0)} />
              </div>,
              outcomes: <TimeChart id="outcomes" title="手戻りと停止" definition={{ metric: "rework", text: "区間ごとのマージ数・停止数・レビュー差し戻し数。" }} data={data} series={outcomes} kind="bar" unit="件" />,
              stops: <StopReasons events={events.current?.events ?? []} />,
              gates: <GateBreakdown rows={rows} />,
            })}
          </div>
        </Section>
        <Section id="ci" title={sections.ci} open={open.ci} onToggle={() => toggle("ci")}>
          <div className={focus === "timing" ? "chart-grid timing-focused" : "chart-grid"}>
            {layout.cards("ci", {
              timing: <div className="chart-lead" id="section-timing"><ExecutionTiming query={base} repo={overview.current?.repo ?? app.meta?.repo} /></div>,
              success: <div className="chart-lead">
                <TimeChart
                  id="ci-success"
                  title="main CI 成功率"
                  definition={{ metric: "ci.successRate", text: "マージ後の main CI が確定したもののうち成功した割合。" }}
                  data={data}
                  series={ciRate}
                  kind="line"
                  unit="%"
                  domain={[0, 100]}
                  format={(v) => number(v, "%", 0)}
                  controls={<label className="toggle"><input type="checkbox" checked={annotate} onChange={(e) => setAnnotate(e.target.checked)} />イベント注釈</label>}
                  footer={annotate && (
                    <small className="secondary annotation-key" role="status">
                      注釈（{annotations.events.length} 件）:
                      {Object.entries(annotationName).map(([kind, name]) => (
                        <span key={kind} className={"mark-" + kind}><b aria-hidden="true">▼</b>{name} {annotations.events.filter((e) => e.kind === kind).length}</span>
                      ))}
                    </small>
                  )}
                />
              </div>,
              slo: <SloCard slo={slo.data} />,
            })}
          </div>
        </Section>
        <Section id="compare" title={sections.compare} open={open.compare} onToggle={() => toggle("compare")}>
          <GroupCompare base={base} layout={layout} />
        </Section>
        <Section id="economics" title={sections.economics} open={open.economics} onToggle={() => toggle("economics")}>
          <EconomicsSection economics={economics} layout={layout} />
        </Section>
        <Section id="evolution" title={sections.evolution} open={open.evolution} onToggle={() => toggle("evolution")}>
          <EvolutionSection evolution={evolution} layout={layout} />
        </Section>
        <Section id="repos" title={sections.repos} open={open.repos} onToggle={() => toggle("repos")}>
          <ReposCompareSection base={base} layout={layout} />
        </Section>
      </div>
    </ChartSyncProvider>
  );
}
