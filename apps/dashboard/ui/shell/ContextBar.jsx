import { AlertTriangle, CheckCircle2, Undo2 } from "lucide-react";
import { useApp } from "../app-context.jsx";
import { RefreshControls, TimeWindow } from "../TimeControls.jsx";
import { Popover } from "../primitives.jsx";
import { time } from "../format.js";
import { compares, rememberRange, selectSharedOption, steps } from "../url-state.js";

function DataStatus({ status, data, meta }) {
  const warnings = [...new Set([...(data?.warnings ?? []), ...(meta?.warnings ?? [])])];
  const failed = status === "error";
  const label = failed
    ? "取得失敗"
    : !data
      ? "読み込み中…"
      : warnings.length
        ? "警告 " + warnings.length + " 件"
        : "最新";
  return (
    <Popover
      label="データの状態"
      className="data-status"
      triggerClass={"status-chip " + (failed ? "bad" : warnings.length ? "warn" : "ok")}
      triggerProps={{ "aria-label": "データの状態: " + label + (data ? "、" + time(data.updatedAt) + " 更新" : "") }}
      trigger={
        <>
          {failed || warnings.length ? <AlertTriangle size={15} aria-hidden="true" /> : <CheckCircle2 size={15} aria-hidden="true" />}
          <span>{label}</span>
          {data && <small>· {time(data.updatedAt)}</small>}
        </>
      }
    >
      <div className="status-popover" role="status">
        {failed && <p className="warn-line">更新に失敗しました。{data && "前回の結果を表示しています。"}</p>}
        {data && <p>同期: {data.source === "github" ? "GitHub" : "ローカルのみ"} · {data.repo}</p>}
        {warnings.length === 0 && !failed && <p>警告はありません。</p>}
        <ul>
          {warnings.map((message, index) => (
            <li key={index}>{message}</li>
          ))}
        </ul>
        {data?.explore.rows.filter((r) => r.ciReason).length > 0 && (
          <p className="secondary">
            CI を判定できない PR: {data.explore.rows.filter((r) => r.ciReason).length} 件
          </p>
        )}
      </div>
    </Popover>
  );
}

export default function ContextBar({ overview }) {
  const app = useApp();
  const charts = app.screen === "analytics" || app.screen === "overview";
  return (
    <div className="context-bar" role="toolbar" aria-label="表示条件">
      <div className="time-controls">
        <TimeWindow range={app.range} onRange={(next) => { rememberRange(next); app.setRange(next); }} />
      </div>
      {charts && (
        <label className="ctx-select">
          <span>粒度</span>
          <select
            aria-label="粒度"
            value={app.step}
            onChange={(event) => selectSharedOption("step", event.target.value, steps)}
          >
            {steps.map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </label>
      )}
      {charts && (
        <label className="ctx-select">
          <span>比較</span>
          <select
            aria-label="比較"
            value={app.cmp}
            onChange={(event) => selectSharedOption("cmp", event.target.value, compares)}
          >
            {compares.map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </label>
      )}
      {app.zoomDepth > 0 && (
        <button type="button" className="zoom-chip" onClick={app.zoomBack}>
          <Undo2 size={14} />
          ズームを戻す
        </button>
      )}
      <div className="ctx-spacer" />
      <div className="time-controls">
        <RefreshControls
          interval={app.interval}
          onInterval={app.setInterval}
          refresh={app.refresh}
          status={overview.loading ? "loading" : overview.status}
          choices={app.refreshChoices}
        />
      </div>
      <DataStatus status={overview.status} data={overview.data} meta={app.meta} />
    </div>
  );
}
