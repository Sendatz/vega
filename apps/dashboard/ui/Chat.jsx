import { createPortal } from "react-dom";
import { ConversationActions, ConversationHistory } from "./ConversationHistory.jsx";
import Markdown from "./components/Markdown.jsx";
import { promptLimit, recentTurns } from "../conversation.mjs";
import { streamLines } from "../stream-lines.mjs";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, ArrowUpRight, Copy, Settings2, Square } from "lucide-react";
import "./task-ask.css";

const messages = {
  400: "質問を送信できませんでした。内容を確認して再試行してください。",
  404: "表示期間にこのタスクが見つかりません。タスクを開き直してください。",
  502: "モデルから回答を取得できませんでした。再試行してください。",
  409: "選択したモデルを利用できません。AI 設定または端末の状態を確認してください。",
};
function latestTurnTop(thread) {
  const latest = thread.lastElementChild;
  if (!latest) return 0;
  const offset = latest.getBoundingClientRect().top - thread.getBoundingClientRect().top + thread.scrollTop;
  return Math.min(offset, thread.scrollHeight - thread.clientHeight);
}

function isAtEnd(log) {
  return log.scrollHeight - log.clientHeight - log.scrollTop <= 2;
}

function shouldFollowReply(log) {
  return log.scrollTop >= latestTurnTop(log) - 1;
}

export function VegaMark({ size = 22 }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M12 0c1.3 7.5 4.5 10.7 12 12-7.5 1.3-10.7 4.5-12 12C10.7 16.5 7.5 13.3 0 12 7.5 10.7 10.7 7.5 12 0Z" />
  </svg>;
}

export function CopyAnswer({ answer, label = "コピー" }) {
  const [feedback, setFeedback] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(answer);
      setFeedback("コピーしました");
    } catch {
      setFeedback("コピーできませんでした");
    }
  }
  return <div className="chat-copy">
    <button type="button" className="link" onClick={copy}><Copy size={15} aria-hidden="true" />{label}</button>
    <span role="status">{feedback}</span>
  </div>;
}

export async function readReply(response, onDelta) {
  if (!/^application\/x-ndjson(?:\s*;|$)/i.test(response.headers.get("content-type") ?? ""))
    return response.json();
  let answer = "";
  for await (const line of streamLines(response.body, 4 * 1024 * 1024)) {
    const event = JSON.parse(line);
    if (event.type === "done" && answer.trim() && Array.isArray(event.sources) &&
        event.sources.every((source) => typeof source === "string") && typeof event.prUnavailable === "boolean")
      return {
        answer, sources: event.sources, prUnavailable: event.prUnavailable, truncated: event.truncated,
        artifacts: event.artifacts, trends: event.trends,
      };
    if (event.type !== "delta" || typeof event.text !== "string")
      throw new Error("Invalid reply");
    answer += event.text;
    if (answer.length > 64000 + 100) throw new Error("Reply too large");
    onDelta(answer);
  }
  throw new Error("Incomplete reply");
}

export default function Chat({ label, heading, drafts, ready, request, options, modelPicker, unavailable, privacy, renderSources, conversation, useSavedEngine, actionsTarget, pendingLabel = "回答を作成中…", placeholder }) {
  const { turns, resetKey, showHistory } = conversation;
  ready = ready && conversation.compatible && !conversation.saving;
  const [question, setQuestion] = useState("");
  const [pending, setPending] = useState(null);
  const [error, setError] = useState(null);
  const [failedModel, setFailedModel] = useState(false);
  const input = useRef(null);
  const thread = useRef(null);
  const active = useRef(null);
  const follow = useRef(false);
  const focusInput = () => input.current?.focus({ preventScroll: true });

  useLayoutEffect(() => {
    const log = thread.current;
    if (follow.current === "end") log.scrollTop = log.scrollHeight;
    if (follow.current === "turn") log.scrollTop = latestTurnTop(log);
    follow.current = false;
  }, [turns, pending]);

  useLayoutEffect(() => {
    const field = input.current;
    field.style.height = "0px";
    field.style.height = field.scrollHeight + "px";
  }, [question]);

  useLayoutEffect(() => {
    thread.current.scrollTop = latestTurnTop(thread.current);
  }, []);

  useLayoutEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, [resetKey]);

  useLayoutEffect(() => {
    setPending(null);
    setQuestion("");
    setError(null);
    setFailedModel(false);
    thread.current.scrollTop = latestTurnTop(thread.current);
  }, [resetKey]);
  useEffect(() => {
    const dialog = thread.current?.closest(".inspector-dialog");
    if (!dialog) return;
    function containWheel(event) {
      if (!event.deltaY || event.ctrlKey || !thread.current?.getClientRects().length) return;
      for (let element = event.target; element instanceof Element && element !== dialog; element = element.parentElement) {
        const remaining = event.deltaY < 0
          ? element.scrollTop
          : element.scrollHeight - element.clientHeight - element.scrollTop;
        if (remaining > 1 && /^(auto|scroll)$/.test(getComputedStyle(element).overflowY)) return;
      }
      event.preventDefault();
    }
    dialog.addEventListener("wheel", containWheel, { passive: false });
    return () => dialog.removeEventListener("wheel", containWheel);
  }, []);


  function stop() {
    active.current?.abort();
    active.current = null;
    setQuestion(pending.draft);
    setPending(null);
    setError("停止しました。");
    focusInput();
  }

  async function send(event) {
    event.preventDefault();
    const submitted = question;
    if (!ready || active.current || !submitted.trim()) return;
    const controller = new AbortController();
    active.current = controller;
    follow.current = shouldFollowReply(thread.current) && "turn";
    setQuestion("");
    setError(null);
    setFailedModel(false);
    setPending({ question: submitted, draft: question });
    focusInput();
    try {
      const response = await request(submitted, recentTurns(turns), controller);
      if (!response.ok) throw new Error(String(response.status));
      let streamed = false;
      const result = await readReply(response, (answer) => {
        if (active.current !== controller || controller.signal.aborted) return;
        follow.current = isAtEnd(thread.current) && "end";
        streamed = true;
        setPending({ question: submitted, draft: question, answer });
      });
      if (active.current !== controller || controller.signal.aborted) return;
      if (typeof result?.answer !== "string" || !result.answer.trim() ||
          !Array.isArray(result.sources) || result.sources.some((source) => typeof source !== "string"))
        throw new Error("Invalid reply");
      follow.current = streamed ? isAtEnd(thread.current) && "end" : shouldFollowReply(thread.current) && "turn";
      const { answer, sources, prUnavailable, truncated, artifacts } = result;
      void conversation.complete({
        question: submitted, answer, sources,
        ...(typeof prUnavailable === "boolean" && { prUnavailable }),
        ...(typeof truncated === "boolean" && { truncated }),
        ...(artifacts && { artifacts }),
      });
    } catch (failure) {
      if (controller.signal.aborted) return;
      setQuestion(question);
      setFailedModel(failure.message === "409");
      setError(messages[failure.message] ?? "回答を取得できませんでした。再試行してください。");
    } finally {
      if (active.current === controller) {
        active.current = null;
        setPending(null);
      }
    }
  }

  function composerKey(event) {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing ||
        event.keyCode === 229 || matchMedia("(pointer: coarse)").matches) return;
    event.preventDefault();
    event.currentTarget.form.requestSubmit();
  }

  return <div className="vega-chat">
    {actionsTarget && createPortal(<ConversationActions conversation={conversation} />, actionsTarget)}
    {showHistory && <ConversationHistory conversation={conversation} />}
    <div className="chat-log" inert={showHistory} ref={thread} role="log" aria-busy={Boolean(pending?.answer)} aria-label={label} tabIndex={0}>
      {!turns.length && !pending && <div className="chat-empty">
        <div className="chat-star"><VegaMark size={30} /></div>
        <h3>{heading}</h3>
        <div className="chat-drafts" role="group" aria-label="質問例">
          {drafts.map((draft) => <button type="button" key={draft} onClick={() => {
            setQuestion(draft);
            setError(null);
            if (!matchMedia("(pointer: coarse)").matches) focusInput();
          }}>{draft}<ArrowUpRight size={15} aria-hidden="true" /></button>)}
        </div>
      </div>}
      {[...turns, ...(pending ? [pending] : [])].map((turn, index) => (
        <article className="chat-turn" key={index} aria-label={`あなたと Vega のやり取り ${index + 1}`}>
          <h3 className="chat-question"><span>{turn.question}</span></h3>
          <div className="chat-identity"><VegaMark size={15} />Vega</div>
          {turn === pending ? (turn.answer
            ? <Markdown text={turn.answer} className="task-ask-answer chat-streaming" />
            : <p role="status" className="chat-pending">{pendingLabel}</p>) : <>
            <Markdown text={turn.answer} className="task-ask-answer" />
            {turn.truncated && <small>参照資料の一部を省略しました。</small>}
            {renderSources(turn)}
            <CopyAnswer answer={turn.answer} />
          </>}
        </article>
      ))}
    </div>
    <form onSubmit={send} className="chat-form task-ask-form" inert={showHistory}>
      {modelPicker?.({ pending: Boolean(pending), turns })}
      <details className="chat-options">
        <summary><Settings2 size={15} aria-hidden="true" /><span>送信設定</span></summary>
        <div>
          {options?.({ pending: Boolean(pending), turns })}
          <div className="chat-privacy">{privacy}</div>
          <button type="button" className="link" onClick={(event) => {
            const details = event.currentTarget.closest("details");
            details.open = false;
            details.querySelector("summary").focus();
          }}>設定を閉じる</button>
        </div>
      </details>
      {conversation.saveError && <p role="alert">{conversation.saveError}</p>}
      {!conversation.compatible
        ? <p role="status">この会話のモデルは選択されていません。別のモデルで聞くには「新しい会話」を選んでください。
          {useSavedEngine && <button type="button" className="link" onClick={useSavedEngine}>元のモデルを使う</button>}
        </p>
        : unavailable && <p>{unavailable}</p>}
      {error && <p className="task-ask-error" role={error === "停止しました。" ? "status" : "alert"}>{error} {failedModel && <a className="ai-link" href="#/settings?chapter=ai">AI 設定</a>}</p>}
      <div className="chat-entry">
        <textarea
          ref={input}
          rows={1}
          value={question}
          aria-label="質問"
          placeholder={placeholder ?? (turns.length ? "追加の質問…" : "Vega に質問…")}
          maxLength={promptLimit}
          readOnly={Boolean(pending)}
          onKeyDown={composerKey}
          onChange={(event) => { setQuestion(event.target.value); setError(null); }}
        />
        {pending ? <button key="stop" className="chat-send" type="button" aria-label="停止" title="停止" onClick={stop}><Square size={16} fill="currentColor" aria-hidden="true" /></button>
          : <button key="send" className="chat-send" type="submit" aria-label={error ? "再試行" : "送信"} title={error ? "再試行" : "送信"} disabled={!ready || !question.trim()}><ArrowUp size={21} aria-hidden="true" /></button>}
      </div>
    </form>
  </div>;
}
