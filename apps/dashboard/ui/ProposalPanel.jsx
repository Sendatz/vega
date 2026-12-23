import { useEffect, useState } from "react";
import { CopyAnswer } from "./Chat.jsx";
import { Badge } from "./primitives.jsx";
import { layerNames } from "./screens/evolution-view.js";

const layers = Object.entries(layerNames).filter(([key]) => key !== "production");
const rollouts = {
  unlinked: ["neutral", "未リンク"], "in-flight": ["neutral", "ロールアウト待ち"], unavailable: ["neutral", "未測定"],
  observing: ["warn", "観察中"], holding: ["good", "再発なし"], recurred: ["bad", "再発"],
};

export function ProposalItem({ proposal, onDecide, onLink }) {
  const { status, rollout } = proposal;
  const [tone, label] = rollouts[rollout?.status] ?? rollouts.unavailable;
  return <li aria-label={proposal.title}>
    <p><b>{proposal.hypothesis}</b></p>
    <small>{layerNames[proposal.recommendedLayer]} · 受け入れ条件: {proposal.acceptanceTest}</small>
    {status === "draft" && <div className="proposal-actions">
      <Badge tone="warn">承認待ち（未実行）</Badge>
      <button type="button" className="primary" onClick={() => onDecide("approved")}>承認</button>
      <button type="button" className="link" onClick={() => onDecide("rejected")}>却下</button>
    </div>}
    {status === "rejected" && <Badge>却下済み</Badge>}
    {status === "approved" && <>
      <code>{proposal.executableHandoff}</code>
      <CopyAnswer answer={proposal.executableHandoff} label="コマンドをコピー" />
      <form className="proposal-actions" onSubmit={(event) => {
        event.preventDefault();
        onLink(new FormData(event.currentTarget).get("taskId"));
      }}>
        <input name="taskId" aria-label="実行タスク ID" placeholder="task-N" pattern="task-\d{1,10}" required defaultValue={proposal.linkedTaskId ?? ""} />
        <button type="submit" className="link">タスクを紐付け</button>
      </form>
      <p><Badge tone={tone}>ロールアウト比較: {label}</Badge> <small>{rollout?.summaryJa}</small></p>
      {rollout?.status === "recurred" && <p role="alert">強化先の防御層: <b>{layerNames[rollout.feedbackLayer] ?? rollout.feedbackLayer}</b></p>}
    </>}
  </li>;
}

export default function ProposalPanel({ open, seed, onToggle, onCreated }) {
  const [proposals, setProposals] = useState(null);
  const [error, setError] = useState("");

  async function load() {
    const response = await fetch("/api/v2/proposals", { cache: "no-store" });
    if (!response.ok) throw new Error();
    setProposals((await response.json()).proposals);
  }
  async function write(path, body) {
    setError("");
    try {
      const response = await fetch("/api/v2/proposals" + path, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error();
      await load();
      return true;
    } catch {
      setError("保存できませんでした。入力内容を確認して再試行してください。");
      return false;
    }
  }
  useEffect(() => {
    if (open) load().catch(() => setError("提案を読み込めませんでした。"));
  }, [open]);

  async function create(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const { targetFiles, causeId, ...input } = Object.fromEntries(new FormData(form));
    const saved = await write("", {
      ...input, causeId: causeId.trim() || null, citations: seed?.citations ?? [],
      targetFiles: targetFiles.split(/[\s,]+/).filter(Boolean),
    });
    if (!saved) return;
    form.reset();
    onCreated();
  }

  return <details className="proposal-panel" open={open} onToggle={(event) => onToggle(event.currentTarget.open)}>
    <summary>変更提案（人間承認ゲート）</summary>
    {open && <div>
      <form className="proposal-form" key={seed?.id ?? "blank"} onSubmit={create}>
        <label>仮説<textarea name="hypothesis" required maxLength={1000} defaultValue={seed?.hypothesis} /></label>
        <label>推奨する防御層<select name="recommendedLayer" defaultValue="types">
          {layers.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select></label>
        <label>受け入れ条件（必須）<textarea name="acceptanceTest" required maxLength={1000} /></label>
        <label>原因 ID（任意）<input name="causeId" defaultValue={seed?.causeId} /></label>
        <label>対象ファイル（任意）<input name="targetFiles" placeholder="src/a.ts, src/b.ts" /></label>
        <button type="submit" className="primary">下書きを保存</button>
      </form>
      {error && <p role="alert">{error}</p>}
      {proposals && !proposals.length && <small>提案はまだありません。</small>}
      <ul>{proposals?.map((proposal) => <ProposalItem key={proposal.id} proposal={proposal}
        onDecide={(decision) => write(`/${proposal.id}/decide`, { decision })}
        onLink={(taskId) => write(`/${proposal.id}/link-task`, { taskId })} />)}</ul>
    </div>}
  </details>;
}
