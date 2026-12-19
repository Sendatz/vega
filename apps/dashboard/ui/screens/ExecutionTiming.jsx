import { useId, useState } from "react";
import { useApi } from "../app-context.jsx";
import TimeChart from "../charts/TimeChart.jsx";
import { duration, number, time } from "../format.js";
import { Badge, Panel } from "../primitives.jsx";
import { hrefFor } from "../url-state.js";
import { useChartPref } from "../use-chart-pref.js";
import "./execution-timing.css";

const metrics = {
  test: { label: "テスト実行", color: "var(--chart-primary)", hint: "Vega の単独テストとタスク内のテストモード" },
  gate: { label: "ゲート内の合計", color: "var(--chart-neutral)", hint: "ゲート内の計測時間の合計（経過時間とは別）" },
  ci: { label: "CI 実行", color: "var(--status-positive)", hint: "push ワークフローの最終試行。開始から最終更新までの推定値" },
  wait: { label: "CI 開始待ち", color: "var(--status-warning)", hint: "ワークフロー作成から開始までの遅延。再実行は集計外" },
};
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

function Summary({ data }) {
  return (
    <dl className="timing-summary">
      {Object.entries(metrics).map(([kind, { label, color, hint }]) => {
        const metric = data.metrics[kind];
        return (
          <div key={kind}>
            <dt title={hint}><i style={{ background: color }} aria-hidden="true" />{label}</dt>
            {metric.n ? (
              <dd>
                <span>P50 <strong>{milliseconds(metric.p50)}</strong></span>
                <span>P95 <strong>{milliseconds(metric.p95)}</strong></span>
                <small>{number(metric.n, " 件")}{kind !== "wait" && <> · <span>失敗 {number(metric.failed, " 件")}</span></>}</small>
              </dd>
            ) : <dd><span>計測なし</span> <small>0 件</small></dd>}
          </div>
        );
      })}
    </dl>
  );
}

function Run({ run, repo }) {
  const { kind, at, durationMs, status, waitMs, mode, taskId, runId } = run;
  const [result, tone] = results[status];
  const runUrl = kind === "ci" && Number.isSafeInteger(runId) && runId > 0 &&
    /^[\w-]+\/[\w.-]+$/.test(repo ?? "") && !repo.endsWith("/.") && !repo.endsWith("/..")
    ? `https://github.com/${repo}/actions/runs/${runId}` : null;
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

export function ExecutionTiming({ query, repo, overviewHref }) {
  const timing = useApi("/api/v2/timings", query);
  const [percentile, setPercentile] = useChartPref("executionTimingPercentile", "p50", (value) => value === "p50" || value === "p95");
  const heading = useId();
  const unavailable = timing.status === "missing" || timing.status === "error";
  const data = timing.fresh && !unavailable ? timing.data : null;
  const measured = data && Object.values(data.metrics).some(({ n }) => n > 0);
  const series = data ? Object.entries(metrics).map(([id, { label, color }]) => ({
    id, label, color, keepGaps: true,
    values: data.metrics[id][percentile === "p50" ? "values" : "p95Values"],
    n: data.metrics[id].counts,
  })) : [];
  return (
    <Panel className="execution-timing" aria-labelledby={heading}>
      <header>
        <h3 id={heading}>実行時間</h3>
        {overviewHref && <a href={overviewHref}>CI と SLO の所要時間を見る</a>}
      </header>
      {data ? <Summary data={data} /> : (
        <p role="status">{unavailable ? "実行時間を取得できませんでした。" : "実行時間を読み込み中…"}</p>
      )}
      {data?.warnings.length > 0 && <details className="timing-warnings">
        <summary>データの注意事項（{data.warnings.length} 件）</summary>
        <ul>{data.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
      </details>}
      {overviewHref && data?.recent.length > 0 && <ul className="timing-latest" aria-label="最新の実行結果">
        <Run run={data.recent[0]} repo={repo} />
      </ul>}
      {!overviewHref && data && <>
        <details className="timing-definitions">
          <summary>集計の定義</summary>
          <p>選択期間内に完了した計測値を集計します。</p>
          <dl>{Object.entries(metrics).map(([kind, { label, hint }]) => (
            <div key={kind}><dt>{label}</dt><dd>{hint}</dd></div>
          ))}</dl>
        </details>
        {measured && (
          <TimeChart
            id="execution-timing" title="所要時間の推移" data={{ ...data, partialFrom: data.buckets.some(({ partial }) => partial) }}
            series={series} format={milliseconds}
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
          />
        )}
        {data.recent.length > 0 && <RecentRuns runs={data.recent} repo={repo} />}
      </>}
    </Panel>
  );
}
