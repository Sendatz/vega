import { useEffect, useRef, useState } from "react";
import { History, Plus } from "lucide-react";

const endpoint = "/api/v2/conversations";

export function engineIdentity(engine, provider, model, effort) {
  return engine === "configured" ? `configured:${provider}:${model}:${effort || "default"}` : engine;
}

async function conversationRequest(url, options) {
  const response = await fetch(url, { cache: "no-store", ...options });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

const empty = { turns: [], summary: null, saving: false, saveError: "", resetKey: 0 };

export function useConversation(taskId, engine) {
  const [chat, setChat] = useState(empty);
  const [historyVersion, setHistoryVersion] = useState(0);
  const [showHistory, setShowHistory] = useState(false);

  function replace(next) {
    setChat((current) => ({ ...next, resetKey: current.resetKey + 1 }));
  }

  function reset() {
    setShowHistory(false);
    replace(empty);
  }

  async function complete(turn) {
    const next = { ...chat, turns: [...chat.turns, turn], saving: !chat.saveError };
    setChat((current) => current === chat ? next : current);
    if (chat.saveError) return;
    let summary;
    let saveError = "";
    try {
      summary = await conversationRequest(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: chat.summary?.id ?? null,
          version: chat.summary?.version ?? 0,
          taskId,
          engine,
          turn,
        }),
      });
    } catch (error) {
      saveError = ["404", "409"].includes(error.message)
        ? "履歴が別の端末で変更されました。この会話の続きは履歴に保存されません。"
        : "会話を保存できませんでした。この会話の続きは履歴に保存されません。";
    }
    if (summary) setHistoryVersion((version) => version + 1);
    setChat((current) => current === next
      ? { ...next, saving: false, summary: summary ?? chat.summary, saveError }
      : current);
  }

  return {
    ...chat, historyVersion, showHistory, setShowHistory, reset, complete, taskId,
    compatible: !chat.summary || chat.summary.engine === engine,
    resume(detail) {
      const { turns, ...summary } = detail;
      replace({ ...empty, turns, summary });
      setShowHistory(false);
    },
    deleted(id) {
      setChat((current) => current.summary?.id === id
        ? { ...empty, resetKey: current.resetKey + 1 }
        : current);
      setHistoryVersion((version) => version + 1);
    },
  };
}

export function ConversationActions({ conversation }) {
  return <>
    <button type="button" className="link conversation-action" aria-expanded={conversation.showHistory}
      onClick={() => conversation.setShowHistory(!conversation.showHistory)}><History size={17} aria-hidden="true" />{conversation.showHistory ? "戻る" : "履歴"}</button>
    <button type="button" className="link conversation-action" onClick={conversation.reset}><Plus size={17} aria-hidden="true" />新しい会話</button>
  </>;
}

function engineLabel(engine) {
  if (engine === "apple") return "Apple Intelligence";
  if (engine === "metrics") return "集計のみ";
  const [, provider, ...parts] = engine.split(":");
  parts.pop();
  return [provider, parts.join(":")].filter(Boolean).join(" · ") || engine;
}

const dates = new Intl.DateTimeFormat("ja-JP", { dateStyle: "medium", timeStyle: "short" });

export function ConversationHistory({ conversation }) {
  const [items, setItems] = useState(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(null);
  const controller = useRef(null);
  const params = new URLSearchParams();
  if (conversation.taskId !== null) params.set("taskId", conversation.taskId);

  async function run(action, fallback) {
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setBusy(true);
    setError("");
    try {
      await action(request.signal);
    } catch (failure) {
      if (!request.signal.aborted) setError(["404", "409"].includes(failure.message)
        ? "履歴が変更されました。再読み込みしてください。" : fallback);
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }

  function load() {
    setConfirm(null);
    return run(async (signal) => {
      const { items } = await conversationRequest(endpoint + (params.size ? "?" + params : ""), { signal });
      if (!signal.aborted) setItems(items);
    }, "履歴を読み込めませんでした。");
  }

  useEffect(() => {
    void load();
    return () => controller.current?.abort();
  }, [conversation.historyVersion]);

  function open(id) {
    void run(async (signal) => {
      const detail = await conversationRequest(endpoint + "/" + encodeURIComponent(id) + (params.size ? "?" + params : ""), { signal });
      if (!signal.aborted) conversation.resume(detail);
    }, "会話を開けませんでした。");
  }

  function remove(item) {
    params.set("version", String(item.version));
    void run(async () => {
      await conversationRequest(endpoint + "/" + encodeURIComponent(item.id) + "?" + params, { method: "DELETE" });
      conversation.deleted(item.id);
    }, "会話を削除できませんでした。");
  }

  return <section className="conversation-history" aria-label="会話履歴" aria-busy={busy || conversation.saving}>
    <h3>会話履歴</h3>
    {conversation.saving ? <p role="status">会話を保存中…</p> : busy && <p role="status">読み込み中…</p>}
    {error && <p role="alert">{error} <button type="button" className="link" onClick={load}>再読み込み</button></p>}
    {!busy && !conversation.saving && !error && items?.length === 0 && <p>保存された会話はありません。</p>}
    {!!items?.length && <ul>
      {items.map((item) => <li key={item.id}>
        <button type="button" className="link conversation-open" disabled={busy || conversation.saving} onClick={() => open(item.id)}>
          <strong>{item.title}</strong>
          <time dateTime={item.updatedAt}>{dates.format(new Date(item.updatedAt))}</time>
          <small>{engineLabel(item.engine)}</small>
        </button>
        <button type="button" className="link" aria-label={item.title + "を削除"} disabled={busy || conversation.saving}
          onClick={() => setConfirm(item.id)}>削除</button>
        {confirm === item.id && <div className="conversation-confirm">
          <span>この会話を削除しますか？</span>
          <button type="button" className="link" disabled={busy || conversation.saving} onClick={() => remove(item)}>削除する</button>
          <button type="button" className="link" disabled={busy} onClick={() => setConfirm(null)}>キャンセル</button>
        </div>}
      </li>)}
    </ul>}
  </section>;
}
