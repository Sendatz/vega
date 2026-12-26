import { CardLayoutContent, CardTitle } from "../components/CardLayout.jsx";
import { useLoadingHeight } from "../use-loading-height.js";
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useApi } from "../app-context.jsx";
import TimingDistribution, { actionsRunUrl } from "./TimingDistribution.jsx";
import TimeChart from "../charts/TimeChart.jsx";
import { duration, number, time } from "../format.js";
import { Badge, Panel, Segmented } from "../primitives.jsx";
import { hrefFor } from "../url-state.js";
import { useChartPref } from "../use-chart-pref.js";
import "./execution-timing.css";

const metrics = {
  test: { label: "テスト実行", color: "var(--chart-primary)", hint: "Vega の単独テストとタスク内のテストモード" },
  gate: { label: "ゲート内の合計", color: "var(--chart-neutral)", hint: "ゲート内の計測時間の合計（経過時間とは別）" },
  ci: { label: "CI 実行", color: "var(--status-positive)", hint: "push ワークフローの最終試行。開始から最終更新までの推定値" },
  wait: { label: "CI 開始待ち", color: "var(--status-warning)", hint: "ワークフロー作成から開始までの遅延。再実行は集計外" },
};
const pairedOs = {
  macos: { label: "macOS", color: "var(--chart-primary)" },
  ubuntu: { label: "Ubuntu", color: "var(--chart-previous)" },
};
const allOs = { ...pairedOs, windows: { label: "Windows", color: "var(--status-positive)" } };

const jobMeasures = { "": "実行時間", Wait: "開始待ち", Check: "npm run check" };

function shownOs(data) {
  const declared = data?.coverage?.missing?.windows !== undefined;
  const measured = Object.keys(jobMeasures).some((suffix) => data?.metrics["windows" + suffix]?.n > 0);
  return declared || measured || data?.coverage?.preStartCancelled?.windows > 0 ? allOs : pairedOs;
}

function collectionNote({ pending }, { paused, stopped, deferred }, loading, requestFailed) {
  if (requestFailed) return "最新の取得に失敗したため、自動取得を停止しました。前回の結果を表示しています。";
  if (stopped) return "自動取得を停止しました。ボタンから再試行できます。";
  if (!pending) return null;
  if (paused) return "自動取得は一時停止中です。";
  if (loading) return "取得中…";
  return deferred ? "ほかの取得を待っています。約5秒後に再試行します。" : "約5秒後に続きを自動取得します。";
}

function JobCoverage({ data, osMap, measure, loading, requestFailed, collection, onLoad, onPause }) {
  const { coverage, canLoad } = data;
  const halted = collection.stopped || requestFailed;
  const note = collectionNote(coverage, collection, loading, requestFailed);
  const { source, total, fetched, pending, failed, partial, missing, missingByMetric, preStartCancelled, batchSize } = coverage;
  const missingFor = (os) => (measure ? missingByMetric?.[os + measure] : missing[os]) ?? 0;
  const systems = Object.entries(osMap);
  const percent = Math.floor(fetched / total * 100);
  return (
    <div className="timing-definitions">
      <p role="status">
        {source === "unavailable" ? "GitHub Actions の実行一覧を取得できませんでした。" : <>
          ワークフロー {fetched} / {total} 件取得
          {total > 0 ? <>（{source === "limited" && "把握済みの実行の "}{percent}%）</> : <> · 対象の完了済みワークフローなし</>}
          {pending > 0 && <> · 未取得 {pending} 件</>}
          {failed > 0 && <> · 取得不可 {failed} 件</>}
          {partial > 0 && <> · 一部取得 {partial} 件（ジョブは先頭100件まで。欠損・無効な計測を除外）</>}
          {source === "limited" && <> · 実行一覧は不完全です（期間内のすべての実行を含みません）</>}
          {systems.some(([os]) => missingFor(os) > 0) && <> · 対象ジョブの計測なし {systems.map(([os, { label }]) => label + " " + missingFor(os) + " 件").join(" / ")}</>}
          {systems.some(([os]) => preStartCancelled?.[os] > 0) && <> · 開始前キャンセル
            {systems.filter(([os]) => preStartCancelled[os] > 0).map(([os, { label }]) => " " + label + " " + preStartCancelled[os] + " 件").join("")}
          </>}
        </>}
      </p>
      {source !== "unavailable" && total > 0 && <progress className="timing-progress" aria-label="CI ジョブ詳細の取得状況" max={total} value={fetched} />}
      {(canLoad || requestFailed) && <div className="timing-controls">
        <button type="button" disabled={loading} onClick={onLoad}>
          {pending ? "残りを取得" : "取得できなかった実行を再試行"}
        </button>
        {pending > 0 && !collection.paused && !halted && <button type="button" onClick={onPause}>取得を一時停止</button>}
        <small>1回につき最大 {batchSize} ワークフロー</small>
        {failed > 0 && <small>取得に失敗した実行は30秒後に再試行できます。</small>}
        {note && <small className="timing-collection" role={halted ? "status" : undefined}>{note}</small>}
      </div>}
      {coverage.cacheUnavailable && <p>取得結果を保存できないため、一時的にメモリー上で保持しています。</p>}
      <details>
        <summary>集計の定義</summary>
        <p>各ワークフローの最終試行にある check ジョブを比較します。実行時間はジョブの開始から完了までの経過時間です。開始待ちはジョブ作成から開始までの推定値で、未割り当てのキャンセルは完了までを含めます。npm run check は該当ステップの開始から完了までの実測値です。時間は CPU 時間と異なります。横軸はワークフローの完了時刻（最終更新）です。</p>
      </details>
    </div>
  );
}

const results = {
  pass: ["成功", "good"],
  fail: ["失敗", "bad"],
  error: ["エラー", "bad"],
  cancelled: ["キャンセル", "neutral"],
  other: ["その他", "neutral"],
};

function milliseconds(value) {
  return value != null && value < 1000 ? number(value, " ms") : duration(value == null ? null : value / 60000);
}

function Summary({ data, displayedMetrics, jobMeasure }) {
  return (
    <dl className="timing-summary">
      {Object.entries(displayedMetrics).map(([kind, { label, color, hint, os }]) => {
        const metric = data.metrics[kind];
        return (
          <div key={kind}>
            <dt title={hint}><i style={{ background: color }} aria-hidden="true" />{label}</dt>
            {metric.n ? (
              <dd>
                <span>P50 <strong>{milliseconds(metric.p50)}</strong></span>
                <span>P95 <strong>{milliseconds(metric.p95)}</strong></span>
                <small>{number(metric.n, " 件")}{kind !== "wait" && jobMeasure !== "Wait" && <> · <span>失敗 {number(metric.failed, " 件")}</span></>}</small>
              </dd>
            ) : <dd><span>計測なし</span> <small>0 件</small></dd>}
            {jobMeasure !== undefined && Object.entries(jobMeasures).filter(([suffix]) => suffix !== jobMeasure).map(([suffix, name]) => (
              <dd key={suffix}><small>{name} P50 <strong>{milliseconds(data.metrics[os + suffix].p50)}</strong></small></dd>
            ))}
          </div>
        );
      })}
    </dl>
  );
}

function Run({ run, repo }) {
  const { kind, at, durationMs, status, waitMs, mode, taskId, runId } = run;
  const [result, tone] = results[status];
  const runUrl = kind === "ci" ? actionsRunUrl(repo, runId) : null;
  return (
    <li>
      <span>{metrics[kind].label} <Badge tone={tone}>{result}</Badge></span>
      <span><strong>{milliseconds(durationMs)}</strong>{kind === "ci" && waitMs != null && <small> · 開始待ち {milliseconds(waitMs)}</small>}</span>
      <time dateTime={new Date(at).toISOString()}>{time(at)}</time>
      {(runUrl || taskId || mode) && <span className="timing-run-links">
        {runUrl && <a href={runUrl} target="_blank" rel="noreferrer">#{runId}</a>}
        {taskId && <a href={hrefFor({ task: taskId })}>{taskId}</a>}
        {mode && <small>{mode}</small>}
      </span>}
    </li>
  );
}

function RecentRuns({ runs, repo }) {
  const [view, setView] = useState("recent");
  const visible = view === "failed"
    ? runs.filter(({ status }) => status === "fail" || status === "error")
    : view === "slow" ? [...runs].sort((a, b) => b.durationMs - a.durationMs || b.at - a.at) : runs;
  return (
    <details className="timing-recent">
      <summary>最近の実行結果</summary>
      <label>表示 <select aria-label="実行結果の表示順" value={view} onChange={(event) => setView(event.target.value)}>
        <option value="recent">新しい順</option>
        <option value="slow">所要時間が長い順</option>
        <option value="failed">失敗とエラー</option>
      </select></label>
      <p className="timing-filter-note">種類ごとに最新10件まで。古い失敗は一覧に含まれない場合があります。</p>
      {visible.length > 0
        ? <ul>{visible.map((run, index) => <Run key={index} run={run} repo={repo} />)}</ul>
        : <p>最近の失敗やエラーはありません。</p>}
    </details>
  );
}

const views = [["trend", "推移"], ["scatter", "散布図"], ["heatmap", "ヒートマップ"]];
const metricOrder = ["ci", "test", "gate", "wait"];

const automaticDelayMs = 5000;
const jobBatchId = () => crypto.getRandomValues(new Uint32Array(4)).join("-");
const pageVisible = () => document.visibilityState !== "hidden";
function watchVisibility(notify) {
  document.addEventListener("visibilitychange", notify);
  return () => document.removeEventListener("visibilitychange", notify);
}
const batchFailed = ({ pending, fetched, failed, deferred }, baseline) =>
  !deferred && (failed > baseline.failed || (pending > 0 && fetched <= baseline.fetched));

export function ExecutionTiming({ query, repo, overviewHref }) {
  const [view, setView] = useChartPref("executionTimingView", "trend", (value) => views.some(([id]) => id === value));
  const [selected, setMetric] = useChartPref("executionTimingMetric", null, (value) => metricOrder.includes(value));
  const [scope, setScope] = useChartPref("executionTimingScope", "overall", (value) => value === "overall" || value === "os");
  const [measure, setMeasure] = useChartPref("executionTimingJobMeasure", "", (value) => Object.hasOwn(jobMeasures, value));
  const jobs = !overviewHref && scope === "os";
  const distribution = !overviewHref && view !== "trend";
  const params = new URLSearchParams(query);
  const rangeKey = JSON.stringify(["from", "to", "minutes"].map((key) => params.get(key)));
  const initialBatch = useMemo(() => jobs ? jobBatchId() : null, [jobs, rangeKey]);
  const [storedCollection, setCollection] = useState(null);
  const collection = storedCollection?.initialBatch === initialBatch ? storedCollection : {
    initialBatch, batch: initialBatch, baseline: { fetched: 0, failed: Infinity }, paused: false, stopped: false,
  };
  const visible = useSyncExternalStore(watchVisibility, pageVisible);
  const dueAt = useRef(null);
  const token = jobs && visible && !collection.paused && !collection.stopped ? collection.batch : null;
  const timing = useApi("/api/v2/timings", distribution || jobs ? {
    ...Object.fromEntries(params),
    ...(distribution ? { distribution: "1" } : {}),
    ...(jobs ? { jobs: "os" } : {}),
  } : query, { requestParams: jobs ? token ? { batch: token } : {} : undefined });
  const coverage = jobs ? timing.current?.coverage : null;
  const collect = (prefix) => setCollection({
    initialBatch, batch: prefix + jobBatchId(), paused: false, stopped: false,
    baseline: { fetched: coverage?.fetched ?? 0, failed: coverage?.failed ?? Infinity },
  });
  const collectNow = () => collect("");
  useEffect(() => {
    if (!jobs || timing.loading || !collection.baseline) return;
    const failed = timing.status !== "ready" || !coverage;
    const deferred = !failed && Boolean(token && coverage.deferred);
    setCollection({
      ...collection, baseline: null, deferred, batch: failed || deferred ? null : token,
      stopped: failed || Boolean(token && batchFailed(coverage, collection.baseline)),
    });
  }, [collection, coverage, jobs, token, timing.loading, timing.status]);
  useEffect(() => {
    if (!token && collection.batch && !collection.baseline) setCollection({ ...collection, batch: null });
  }, [collection, token]);
  const automatic = visible && !collection.baseline && !collection.paused && !collection.stopped && coverage?.pending > 0;
  useEffect(() => {
    if (!automatic) {
      dueAt.current = null;
      return undefined;
    }
    if (timing.status !== "ready" && !(collection.deferred && timing.loading)) return undefined;
    dueAt.current ??= Date.now() + automaticDelayMs;
    const next = setTimeout(() => collect("auto-"), Math.max(0, dueAt.current - Date.now()));
    return () => clearTimeout(next);
  }, [automatic, collection, coverage, timing.status]);
  const [percentile, setPercentile] = useChartPref("executionTimingPercentile", "p50", (value) => value === "p50" || value === "p95");
  const heading = useId();
  const requestFailed = timing.status === "missing" || timing.status === "error";
  const unavailable = !coverage && (requestFailed || (jobs && timing.status === "ready"));
  const data = timing.fresh && !unavailable && (!jobs || coverage) ? timing.data : null;
  const jobOs = jobs ? shownOs(data) : undefined;
  const displayedMetrics = jobs ? Object.fromEntries(Object.entries(jobOs).map(([id, { color, label }]) =>
    [id + measure, { os: id, color, label: label + " " + jobMeasures[measure] }])) : metrics;
  const size = useLoadingHeight(!timing.fresh && timing.loading);
  const metric = jobs ? measure : selected ?? metricOrder.find((id) => data?.metrics[id].n > 0) ?? "ci";
  const measured = data && Object.keys(displayedMetrics).some((id) => data.metrics[id].n > 0);
  const series = data ? Object.entries(displayedMetrics).map(([id, { label, color }]) => ({
    id, label, color, bridgeGaps: true,
    values: data.metrics[id][percentile === "p50" ? "values" : "p95Values"],
    n: data.metrics[id].counts,
  })) : [];
  return (
    <Panel {...size} className="execution-timing" aria-labelledby={heading}>
      <header>
        <div className="timing-title"><CardTitle as="h3" id={heading}>実行時間</CardTitle></div>
        {overviewHref && <a href={overviewHref}>CI と SLO の所要時間を見る</a>}
      </header>
      {!overviewHref && <div className="timing-controls">
        <select aria-label="実行時間の集計対象" value={scope} onChange={(event) => setScope(event.target.value)}>
          <option value="overall">全体</option>
          <option value="os">CI ジョブ（OS別）</option>
        </select>
        {jobs && <select aria-label="CI ジョブの時間指標" value={measure} onChange={(event) => setMeasure(event.target.value)}>
          {Object.entries(jobMeasures).map(([suffix, label]) => <option key={suffix} value={suffix}>{label}</option>)}
        </select>}
      </div>}
      {data?.coverage && <JobCoverage data={data} osMap={shownOs(data)} measure={measure} loading={timing.loading && !collection.deferred}
        requestFailed={requestFailed} collection={collection} onLoad={collectNow}
        onPause={() => setCollection({ ...collection, paused: true })}
      />}
      {jobs && unavailable && <div className="timing-controls">
        <button type="button" onClick={collectNow}>実行時間を再取得</button>
      </div>}
      {data ? <Summary data={data} displayedMetrics={displayedMetrics} jobMeasure={jobs ? measure : undefined} /> : (
        <p role="status">{unavailable ? "実行時間を取得できませんでした。" : "実行時間を読み込み中…"}</p>
      )}
      {data?.warnings.length > 0 && <details className="timing-warnings">
        <summary>データの注意事項（{data.warnings.length} 件）</summary>
        <ul>{data.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
      </details>}
      {overviewHref && data?.recent.length > 0 && <ul className="timing-latest" aria-label="最新の実行結果">
        <Run run={data.recent[0]} repo={repo} />
      </ul>}
      {!overviewHref && <>
        {data && !jobs && <details className="timing-definitions">
          <summary>集計の定義</summary>
          <p>選択期間内に完了した計測値を集計します。CI 実行はワークフロー内のランナー待ちを含みます。CI 開始待ちはワークフロー自体の開始までの時間です。</p>
          <dl>{Object.entries(metrics).map(([kind, { label, hint }]) => (
            <div key={kind}><dt>{label}</dt><dd>{hint}</dd></div>
          ))}</dl>
        </details>}
        <CardLayoutContent>
          <div className="timing-controls">
            <Segmented value={view} options={views} onChange={setView} label="所要時間の表示形式" />
            {distribution && !jobs && <select aria-label="所要時間の指標" value={metric} onChange={(event) => setMetric(event.target.value)}>
              {metricOrder.map((id) => <option key={id} value={id}>{metrics[id].label}</option>)}
            </select>}
          </div>
          {distribution ? <TimingDistribution repo={repo} key={view + metric} data={data} mode={view} metric={metric} label={jobs ? jobMeasures[measure] : displayedMetrics[metric].label} jobOs={jobOs} stepOutcome={jobs && measure === "Check"}
            empty={!data ? unavailable ? "実行時間を取得できませんでした。" : "実行時間を読み込み中…" : null}
          /> : <TimeChart
            id={jobs ? "execution-timing-jobs" : "execution-timing"} title={jobs ? "CI ジョブの" + jobMeasures[measure] + "の推移" : "所要時間の推移"} show={Boolean(measured)}
            data={measured ? { ...data, partialFrom: data.buckets.some(({ partial }) => partial) } : null}
            series={series} format={milliseconds} unit=" ms"
            definition={{ text: "選択した粒度の各区間で集計。P50 は中央値、P95 は計測値の 95% が収まる目安です。n は計測件数です。" }}
            columns={[
              { key: "start", label: "開始" }, { key: "end", label: "終了" },
              ...series.flatMap(({ id, label }) => [
                { key: "v_" + id, label: label + " (ms)", num: true },
                { key: "n_" + id, label: label + " n", num: true },
              ]),
            ]}
            controls={<label>表示 <select aria-label="推移のパーセンタイル" value={percentile} onChange={(event) => setPercentile(event.target.value)}>
              <option value="p50">P50（中央値）</option>
              <option value="p95">P95</option>
            </select></label>}
          />}
        </CardLayoutContent>
        {data?.recent.length > 0 && <RecentRuns runs={data.recent} repo={repo} />}
      </>}
    </Panel>
  );
}
