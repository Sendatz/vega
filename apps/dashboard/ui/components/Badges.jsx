import { CircleCheck, CircleX, Clock3, ExternalLink } from "lucide-react";
import { ciNames, stageName } from "../format.js";

export function CiTag({ state }) {
  const Icon = { success: CircleCheck, failure: CircleX, pending: Clock3 }[
    state
  ];
  return Icon ? (
    <span className={"ci-tag " + state}>
      <Icon size={14} />
      {ciNames[state]}
    </span>
  ) : (
    <span className="secondary">—</span>
  );
}
export function Stage({ task }) {
  return <span className={"stage " + task.stage}>{stageName(task.stage)}</span>;
}
export function PrLink({ task, repo }) {
  if (task.pr == null) return "—";
  if (!Number.isInteger(task.pr) || !/^[-\w.]+\/[-\w.]+$/.test(repo))
    return "#" + task.pr;
  return (
    <a
      className="link"
      href={"https://github.com/" + repo + "/pull/" + task.pr}
      target="_blank"
      rel="noreferrer"
      onClick={(e) => e.stopPropagation()}
    >
      #{task.pr}
      <ExternalLink size={12} />
    </a>
  );
}

export function ParentPrLink({ task, repo }) {
  if (!Number.isSafeInteger(task.parentPr) || task.parentPr <= 0 || !/^[-\w.]+\/[-\w.]+$/.test(repo)) return "—";
  return <a className="link" href={`https://github.com/${repo}/pull/${task.parentPr}`} target="_blank" rel="noreferrer" onClick={(event) => event.stopPropagation()}>依存 PR 待ち · #{task.parentPr}<ExternalLink size={12} /></a>;
}

export function GateLabels({ task }) {
  if (!task.currentGate) return <span className="secondary">—</span>;
  const labels = task.gateLabels ?? [];
  return <span className="gate-labels" title={(task.gateReasons ?? []).join(" · ")}>{labels.length ? labels.map((label) => <span className={`gate-label ${label}`} key={label}>{label === "implementation" ? "実装起因" : "インフラ起因"}</span>) : <span className="gate-label unknown">原因未確定</span>}</span>;
}
