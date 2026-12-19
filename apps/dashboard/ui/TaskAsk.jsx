import { useLayoutEffect, useState } from "react";
import { providerNames, useIntelligence } from "./Intelligence.jsx";
import Chat from "./Chat.jsx";
import { engineIdentity, useConversation } from "./ConversationHistory.jsx";

const sources = {
  task: ["タスクの内容", "content"],
  history: ["作業履歴", "summary"],
  pr: ["関連 PR の内容", "content"],
};

function suggestions(task) {
  if (task.stage === "stopped") return ["何が原因で作業が止まりましたか？", "再開する前に何を確認すべきですか？"];
  if (task.currentGate) return ["どのチェックが失敗しましたか？", "次に何を確認すればいい？"];
  if (task.failures > 0) return ["レビューで何を指摘されましたか？", "現在の状況を教えてください。"];
  if (task.stage === "merged") return ["このタスクでは何が完了しましたか？", "完了までにどんな経緯がありましたか？"];
  return ["このタスクの目的は何ですか？", "次に何を確認すればいい？"];
}

function TaskConversation({ task, range, config, onSource, settingsKey, actionsTarget }) {
  const storageKey = "vega.task-ask.engine:" + settingsKey;
  const [selectedEngine, setSelectedEngine] = useState(() => {
    try { return localStorage.getItem(storageKey); } catch { return null; }
  });
  const [includeReference, setIncludeReference] = useState(true);
  const [includePr, setIncludePr] = useState(false);
  const { askProvider, askModel, askEffort } = config;
  const configured = Boolean(askModel && askProvider !== "off" &&
    (askProvider === "ollama" || config.keyStatus?.[askProvider]));
  const engine = selectedEngine === "configured" && configured || selectedEngine === "apple" && config.taskAsk.apple
    ? selectedEngine : configured && askProvider === "ollama" ? "configured" : config.taskAsk.apple ? "apple" : "";
  const conversation = useConversation(task.id, engineIdentity(engine, askProvider, askModel, askEffort));
  useLayoutEffect(() => setIncludePr(false), [conversation.resetKey, engine]);
  const savedEngine = [
    config.taskAsk.apple && "apple",
    configured && engineIdentity("configured", askProvider, askModel, askEffort),
  ].find((identity) => identity && identity === conversation.summary?.engine);
  function chooseEngine(value) {
    setSelectedEngine(value);
    try { localStorage.setItem(storageKey, value); } catch {}
  }
  const ready = engine === "configured" ? configured : engine === "apple" && config.taskAsk.apple;
  const hasTaskBody = !task.id.startsWith("pr-");
  const remote = engine === "configured" && configured && askProvider !== "ollama";
  const canIncludePr = Number.isSafeInteger(task.pr) && task.pr > 0;
  const model = [providerNames[askProvider], askModel, askEffort !== "default" && askEffort].filter(Boolean).join(" · ") + (askProvider === "ollama" ? "（端末内）" : "");

  function request(submitted, turns, controller) {
    const params = new URLSearchParams({ from: new Date(range.from).getTime(), to: new Date(range.to).getTime() });
    return fetch("/api/task-ask?" + params, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
      signal: controller.signal,
      body: JSON.stringify({
        taskId: task.id,
        question: submitted,
        engine,
        ...(engine === "configured" ? { route: { provider: askProvider, model: askModel, effort: askEffort || "default" } } : {}),
        includePr: canIncludePr && includePr,
        includeReference,
        turns,
      }),
    });
  }

  return <Chat
    label="このタスクの会話"
    heading="Vega に聞いてみる"
    drafts={suggestions(task)}
    ready={ready}
    conversation={conversation}
    actionsTarget={actionsTarget}
    useSavedEngine={savedEngine && (() => chooseEngine(savedEngine === "apple" ? "apple" : "configured"))}
    request={request}
    modelPicker={({ pending, turns }) => (config.taskAsk.apple || configured) && (
      <label className="task-ask-engine">
        <span className="sr-only">使用するモデル</span>
        <select value={engine} disabled={pending || (turns.length > 0 && conversation.compatible)} onChange={(event) => chooseEngine(event.target.value)}>
          {!engine && <option value="" disabled>使用するモデルを選択</option>}
          {configured && <option value="configured">{model}</option>}
          {config.taskAsk.apple && <option value="apple">Apple Intelligence（端末内）</option>}
        </select>
      </label>
    )}
    options={({ pending }) => (
      <>
        <label className="task-ask-pr">
          <input type="checkbox" checked={includeReference} disabled={pending} onChange={(event) => setIncludeReference(event.target.checked)} />
          タスクの情報と作業履歴を含める
        </label>
        {canIncludePr && <label className="task-ask-pr">
          <input type="checkbox" checked={includePr} disabled={pending} onChange={(event) => setIncludePr(event.target.checked)} />
          関連 PR #{task.pr} の本文を含める
        </label>}
      </>
    )}
    unavailable={!ready && (engine || (!configured && !config.taskAsk.apple)) && <>モデルを利用できません。 <a className="ai-link" href="#/settings?chapter=ai">AI 設定</a></>}
    privacy={
        <small>質問、直近のやり取り{includeReference && "、タスクの情報と作業履歴"}{canIncludePr && includePr && "、関連 PR の本文"}を{engine === "apple" || (engine === "configured" && askProvider === "ollama") ? "端末内で処理します。" : engine === "configured" ? `${providerNames[askProvider]} に送信します。` : "選んだモデルに渡します。"}{remote && " API 利用料が発生する場合があります。"}</small>
    }
    renderSources={(turn) => <>
      <div className="task-ask-sources">
        {Object.entries(sources).map(([key, [label, selector]]) =>
          turn.sources?.includes(key) && (key !== "pr" || canIncludePr) &&
            <button type="button" key={key} className="link" onClick={() => onSource?.(key === "task" && !hasTaskBody ? "summary" : selector)}>
              {key === "task" && !hasTaskBody ? "タスク情報" : label}
            </button>
        )}
      </div>
      {turn.prUnavailable && <small>関連 PR の本文を取得できませんでした。</small>}
    </>}
  />;
}

export default function TaskAskThread({ task, range, onSource, actionsTarget }) {
  const { config } = useIntelligence();
  if (typeof config?.taskAsk?.apple !== "boolean")
    return <p className="note">質問機能を読み込めませんでした。AI 設定を確認してください。</p>;
  const settingsKey = JSON.stringify([config.taskAsk.apple, config.askProvider, config.askModel,
    config.askEffort, config.keyStatus?.[config.askProvider]]);
  return (
    <section className="task-ask" aria-label="タスクへの質問">
      <TaskConversation key={settingsKey} {...{ task, range, config, onSource, settingsKey, actionsTarget }} />
    </section>
  );
}
