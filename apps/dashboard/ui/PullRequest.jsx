import Markdown from "./components/Markdown.jsx";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Analysis, InlineTranslation } from "./Intelligence.jsx";
import TranslationContent from "./inspector/TranslationContent.jsx";
import "./pr.css";

const states = {
  OPEN: "オープン",
  MERGED: "マージ済み",
  CLOSED: "クローズ済み",
};

function Body({ text }) {
  const ref = useRef(null);
  const [expanded, setExpanded] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    if (expanded) return;
    const body = ref.current;
    const observer = new ResizeObserver(() =>
      setLong(body.scrollHeight > body.clientHeight),
    );
    observer.observe(body);
    return () => observer.disconnect();
  }, [expanded, text]);
  return (
    <>
      {long && (
        <button
          className="link"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "折りたたむ" : "全文を表示"}
        </button>
      )}
      <Markdown ref={ref} className={expanded ? "" : "pr-preview"} text={text} />
    </>
  );
}

export function PullRequestBody({ number, japanese, open = true }) {
  const [pr, setPr] = useState();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const response = await fetch("/api/pr?number=" + number + "&quick=1", {
          signal,
        });
        if (!response.ok) throw new Error(String(response.status));
        const result = await response.json();
        if (!signal.aborted) setPr(result);
        if (result.translating && !signal.aborted) {
          try {
            const translated = await fetch("/api/pr?number=" + number, {
              signal,
            });
            if (!translated.ok) throw new Error();
            const next = await translated.json();
            if (!signal.aborted) setPr(next);
          } catch {
            if (!signal.aborted) setPr({ ...result, translating: false });
          }
        }
      } catch {
        if (!signal.aborted) setPr(null);
      }
    }
    load();
    return () => controller.abort();
  }, [number, attempt]);

  if (pr === undefined) return <p role="status">PR #{number} を読み込み中…</p>;
  if (!pr)
    return (
      <p role="status" className="inspector-pr-content pr-copy">
        PR #{number} を取得できませんでした。{" "}
        <button
          className="link"
          onClick={() => {
            setPr(undefined);
            setAttempt(attempt + 1);
          }}
        >
          再試行
        </button>
      </p>
    );

  const translatedTitle = japanese && pr.titleJa;
  return (
    <div className="inspector-pr-content pr-copy">
      <h3>PR #{number}<small>{states[pr.state]}</small></h3>
      <Analysis kind="pr" title={pr.title} body={pr.body} active={open} />
      <InlineTranslation kind="pr" title={pr.title} body={pr.body} enabled={japanese} active={open}>
        {(translation) => (
          <TranslationContent original={pr.body} stored={japanese && pr.bodyJa} label="PR 本文の言語"
            canSwitch={translatedTitle && translatedTitle !== pr.title} translation={translation}>
            {(body, original) => (
              <>
                <strong>{(!original && translatedTitle) || pr.title}</strong>
                {body?.trim() ? <Body text={body} /> : <p>PR の本文はありません。</p>}
              </>
            )}
          </TranslationContent>
        )}
      </InlineTranslation>
    </div>
  );
}
