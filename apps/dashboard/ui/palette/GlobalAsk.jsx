import { useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ExternalLink, Search, X } from "lucide-react";
import Chat, { CopyAnswer, VegaMark } from "../Chat.jsx";
import ProposalPanel from "../ProposalPanel.jsx";
import { ConversationActions, engineIdentity, useConversation } from "../ConversationHistory.jsx";
import { providerNames, useIntelligence } from "../Intelligence.jsx";
import { navigate } from "../url-state.js";

const drafts = ["今の開発状況をまとめて", "改善するなら何から始める？", "CI の状況は？"];
const chartLabels = {
  throughput: "スループット", "cycle-distribution": "サイクルタイム分布", "stage-dwell": "工程別滞留", cfd: "累積フロー",
  "first-pass": "初回合格率", outcomes: "完了内訳", "ci-success": "マージ後 CI と SLO",
  "economics-models": "モデル別経済性", "economics-regressions": "コホート回帰率", "evolution-pyramid": "7層逆ピラミッド",
  "evolution-recurring": "再発原因", "evolution-backtests": "検出器バックテスト", "evolution-fixes": "構造的修正の再発監査",
  "repos-compare": "リポジトリ比較",
};

export function AskArtifacts({ artifacts, onOpenView }) {
  const { chart, savedView, cliEquivalent } = artifacts ?? {};
  if (!chart && !savedView && !cliEquivalent) return null;
  return <div className="ask-artifacts">
    {chart && <p><span className="badge scope">{chartLabels[chart.id] ?? chart.id}</span> {chart.summaryJa}</p>}
    {savedView && <button type="button" className="link" onClick={() => onOpenView(savedView.href)}>{savedView.labelJa ?? "保存ビューを開く"}</button>}
    {cliEquivalent && <><code>{cliEquivalent}</code><CopyAnswer answer={cliEquivalent} label="コマンドをコピー" /></>}
  </div>;
}

export default function GlobalAsk(props) {
  const { config } = useIntelligence();
  const settingsKey = JSON.stringify([config?.taskAsk?.apple, config?.askProvider, config?.askModel,
    config?.askEffort, config?.keyStatus?.[config?.askProvider]]);
  return <GlobalConversation key={settingsKey} {...props} config={config} settingsKey={settingsKey} />;
}

function GlobalConversation({ mode, onModeChange, overview, config, settingsKey }) {
  const storageKey = "vega.ask.engine:" + settingsKey;
  const [selection, setSelection] = useState(() => {
    try { return localStorage.getItem(storageKey); } catch { return null; }
  });
  const [includeReference, setIncludeReference] = useState(true);
  const [proposal, setProposal] = useState({ open: false, seed: null });
  const draftKey = useRef(0);
  const range = overview.fresh ? overview.data?.range : null;
  const provider = config?.askProvider;
  const model = config?.askModel;
  const apple = config?.taskAsk?.apple;
  const remote = provider !== "ollama";
  const configured = Boolean(model && (provider === "ollama" || config?.keyStatus?.[provider]));
  const engine = (selection === "metrics" || selection === "apple" && apple || selection === "configured" && configured ? selection : null) ?? (apple ? "apple" : configured && !remote ? "configured" : "metrics");

  const conversation = useConversation(null, engineIdentity(engine, provider, model, config?.askEffort));

  const savedEngine = [
    "metrics",
    apple && "apple",
    configured && engineIdentity("configured", provider, model, config?.askEffort),
  ].find((identity) => identity && identity === conversation.summary?.engine);
  function chooseEngine(value) {
    setSelection(value);
    try { localStorage.setItem(storageKey, value); } catch {}
  }

  const close = () => onModeChange(null);
  function openSource(target) {
    close();
    navigate(target);
  }
  function openView(href) {
    close();
    window.location.hash = href;
  }
  function draftFrom({ question, artifacts, sources }) {
    setProposal({ open: true, seed: {
      id: ++draftKey.current,
      hypothesis: (artifacts?.chart?.summaryJa ?? question).slice(0, 1000),
      causeId: sources.find((source) => source.startsWith("cause:"))?.slice(6),
      citations: sources,
    } });
  }
  function request(question, turns, controller) {
    const params = new URLSearchParams({ from: Date.parse(range.from), to: Date.parse(range.to) });
    const legacy = selection === null && !apple && !configured &&
      (!provider || provider === "off") && !turns.length && question.length <= 500;
    if (legacy) params.set("q", question);
    return fetch("/api/ask?" + params, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(!legacy && { Accept: "application/x-ndjson" }) },
      body: legacy ? "{}" : JSON.stringify({
        question,
        turns,
        ...(engine !== "metrics" && { includeReference }),
        engine,
        ...(engine === "configured" && { route: { provider, model, effort: config.askEffort || "default" } }),
      }),
      signal: controller.signal,
      cache: "no-store",
    });
  }

  return <Dialog.Root open={mode === "ask"} onOpenChange={(open) => { if (!open) close(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="overlay" />
      <Dialog.Content className="dialog chat-dialog">
        <div className="chat-dialog-inner">
          <header className="chat-header">
            <Dialog.Title><VegaMark size={19} />Ask Vega</Dialog.Title>
            <ConversationActions conversation={conversation} />
            <button type="button" className="link chat-switch" onClick={() => onModeChange("search")}><Search size={16} aria-hidden="true" /><span>コマンド検索</span></button>
            <Dialog.Close className="chat-close" aria-label="閉じる"><X size={20} aria-hidden="true" /></Dialog.Close>
          </header>
          <Dialog.Description className="sr-only">Vega と会話できます。</Dialog.Description>
          <ProposalPanel {...proposal}
            onToggle={(open) => setProposal((current) => ({ ...current, open }))}
            onCreated={() => setProposal((current) => ({ ...current, seed: null }))} />
          <Chat
            label="ダッシュボードの会話"
            heading={engine === "metrics" ? "開発の状況を聞いてみる" : "Vega に聞いてみる"}
            drafts={drafts}
            ready={Boolean(range && config)}
            request={request}
            pendingLabel={engine === "metrics" ? "集計中…" : undefined}
            placeholder={engine === "metrics" ? "開発データに質問…" : undefined}
            conversation={conversation}
            useSavedEngine={savedEngine && (() => chooseEngine(savedEngine.startsWith("configured:") ? "configured" : savedEngine))}
            modelPicker={() => (
              <label className="task-ask-engine">
                <span className="sr-only">使用するモデル</span>
                <select value={engine} onChange={(event) => {
                  chooseEngine(event.target.value);
                  conversation.reset();
                }}>
                  {apple && <option value="apple">Apple Intelligence（端末内）</option>}
                  {configured && <option value="configured">{providerNames[provider]} · {model}{!remote && "（端末内）"}</option>}
                  <option value="metrics">集計のみ</option>
                </select>
              </label>
            )}
            options={({ pending }) => engine !== "metrics" && <label className="task-ask-pr">
              <input type="checkbox" checked={includeReference} disabled={pending} onChange={(event) => setIncludeReference(event.target.checked)} />
              開発データを含める
            </label>}
            privacy={<small>{engine === "metrics"
              ? "質問と期間内の集計をローカルで処理します。会話履歴をモデルには送信しません。"
              : <>質問、直近のやり取り{includeReference && "、表示期間または質問で指定した期間の開発データ"}を{engine === "configured" && remote
                ? `${providerNames[provider]} に送信します。API 利用料が発生する場合があります。`
                : "端末内で処理します。"}</>}
              {configured && remote && engine !== "configured" && " クラウドのモデルを選ぶと API 利用料が発生する場合があります。"}</small>}
            renderSources={(turn) => <><div className="task-ask-sources">
              {turn.sources?.map((source, i) => {
                if (source.startsWith("task:"))
                  return <button type="button" key={i} className="link" onClick={() => openSource({ task: source.slice(5), pane: null })}>{source.slice(5)}</button>;
                if (source === "#health")
                  return <button type="button" key={i} className="link" onClick={() => openSource({ screen: "analytics", section: "ci", task: null })}>健全性の詳細</button>;
                if (/^https?:\/\//i.test(source))
                  return <a key={i} className="link" href={source} target="_blank" rel="noreferrer">{source}<ExternalLink size={12} aria-hidden="true" /></a>;
                return <small key={i}>{source}</small>;
              })}
              {!!turn.sources?.length && <button type="button" className="link" onClick={() => openSource({ screen: "analytics", task: null })}>分析で開く</button>}
            </div>
            <AskArtifacts artifacts={turn.artifacts} onOpenView={openView} />
            <button type="button" className="link" onClick={() => draftFrom(turn)}>この回答から変更提案を下書き</button></>}
          />
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
