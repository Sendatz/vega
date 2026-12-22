import { CircleCheck } from "lucide-react";
import { useApi } from "../app-context.jsx";
import { CardGrip, CardTitle } from "../components/CardLayout.jsx";
import { duration, taskStageNames } from "../format.js";
import { hrefFor } from "../url-state.js";

const workerStates = { working: ["稼働中", "good"], idle: ["待機中", ""], done: ["完了", ""] };
const workerRank = Object.keys(workerStates);
const severities = { critical: ["重大", "bad"], high: ["高", "warn"], medium: ["中", ""] };
const kinds = {
  "automation-hold": "自動マージ保留",
  "human-intervention": "人間介入中",
  "ci-failure": "CI 失敗",
  "gate-failure": "ゲート失敗",
  "dependency-blocked": "依存待ち",
  stale: "滞留",
};
const rank = (worker) => (workerRank.indexOf(worker.state) + 1 || workerRank.length + 1);

function Pill({ tone, children }) {
  return <span className={"pill " + tone}>{children}</span>;
}

function Workers({ workers, leases }) {
  const shown = [...workers].sort((a, b) => rank(a) - rank(b)).slice(0, 6);
  return (
    <div>
      <h3 className="subhead">稼働ワーカー / ディスパッチ</h3>
      {leases.length > 0 && (
        <p className="factory-leases">
          {leases.map((lease) => <span key={lease.requestId} className="badge scope">{lease.taskId} · {lease.stage}</span>)}
        </p>
      )}
      <ul className="factory-list">
        {shown.map((worker, index) => {
          const [label, tone] = workerStates[worker.state] ?? [worker.state, ""];
          return (
            <li key={index + ":" + worker.sessionId}>
              <Pill tone={tone}>{label}</Pill>
              <span className="factory-text">
                <b>{worker.agent}</b> · {worker.workspace || worker.branch}
                {worker.title && <small>{worker.title}</small>}
              </span>
            </li>
          );
        })}
      </ul>
      {!shown.length && !leases.length && <p className="factory-calm">稼働中のワーカーはありません</p>}
    </div>
  );
}

function Blockers({ blockers }) {
  return (
    <div>
      <h3 className="subhead">ブロッカー {blockers.length > 0 && <small>{blockers.length} 件</small>}</h3>
      <ul className="factory-list">
        {blockers.slice(0, 5).map((b) => {
          const [label, tone] = severities[b.severity] ?? [b.severity, ""];
          return (
            <li key={b.id}>
              <Pill tone={tone}>{label}</Pill>
              <span className="factory-text">
                {b.taskId ? <a href={hrefFor({ task: b.taskId })}>{b.title}</a> : b.title}
                <small>{kinds[b.kind] ?? b.kind}{b.taskId && " · " + b.taskId}</small>
              </span>
              <span className="factory-age">{b.ageMinutes != null ? duration(b.ageMinutes) : "—"}</span>
            </li>
          );
        })}
      </ul>
      {!blockers.length && <p className="factory-calm"><CircleCheck size={14} aria-hidden="true" /> ブロッカーなし</p>}
    </div>
  );
}

function Dependencies({ dependencies }) {
  const parents = dependencies.filter((d) => d.childIds.length).sort((a, b) => b.blocked - a.blocked).slice(0, 5);
  return (
    <div>
      <h3 className="subhead">タスク依存・分割チェーン</h3>
      <ul className="factory-list">
        {parents.map((d) => (
          <li key={d.id}>
            <span className={"stage " + d.stage}>{taskStageNames[d.stage] ?? d.stage}</span>
            <span className="factory-text">
              <a href={hrefFor({ task: d.id })}>{d.id}</a>
              <small>{d.title}</small>
            </span>
            <span className="factory-age">{d.blocked ? "子タスク残 " + d.openChildCount + " 件" : "解消済み"}</span>
          </li>
        ))}
      </ul>
      {!parents.length && <p className="factory-calm">分割中のタスクはありません</p>}
    </div>
  );
}

export default function LiveFactory({ staleMinutes }) {
  const { data, status } = useApi("/api/v2/factory", { staleMinutes });
  const orca = data?.orca;
  return (
    <section className="factory-panel panel" aria-label="ライブファクトリー">
      <div className="factory-head">
        <CardTitle grip={false}>ライブファクトリー</CardTitle>
        {orca && (orca.available
          ? <span className="badge live">Orca 接続中 · ワーカー {orca.summary.workers}（稼働 {orca.summary.working}）· ワークツリー {orca.summary.worktrees}</span>
          : <span className="badge">Orca 未接続</span>)}
        <CardGrip />
      </div>
      {data ? (
        <div className="factory-columns">
          <Workers workers={orca.workers} leases={data.queues.dispatch?.activeLeases ?? []} />
          <Blockers blockers={data.blockers} />
          <Dependencies dependencies={data.queues.dependencies} />
        </div>
      ) : (
        <p className="factory-calm">{status === "error" || status === "missing" ? "状況を取得できませんでした" : "読み込み中…"}</p>
      )}
    </section>
  );
}
