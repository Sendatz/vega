import { useEffect, useRef, useState } from "react";

const titleResults = new Map();
const titleRequests = new Map();
const titleControllers = new Map();
export function sourceTitle(task) {
  return task.originalTitle || task.title || "";
}
export function titleCacheKey(mode, route, title) {
  return JSON.stringify([mode, route?.provider, route?.model, route?.effort, title]);
}
export function cachedTitleTranslation(mode, route, title) {
  if (!title || !route) return undefined;
  return titleResults.get(titleCacheKey(mode, route, title))?.text;
}
function titleRequest(title, mode, route, signal) {
  return fetch("/api/generate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal,
    body: JSON.stringify({
      operation: mode === "list" ? "list-title-translation" : "detail-title-translation",
      mode: "auto",
      kind: "task",
      title,
      body: "",
      provider: route.provider,
      model: route.model,
      effort: route.effort || "default",
    }),
  }).then((response) => {
    if (!response.ok) throw new Error(String(response.status));
    return response.json();
  });
}
function sharedTitleRequest(title, mode, route, signal) {
  const key = titleCacheKey(mode, route, title);
  if (titleResults.has(key)) return Promise.resolve(titleResults.get(key));
  if (titleRequests.has(key)) return titleRequests.get(key);
  titleControllers.set(key, signal);
  const request = titleRequest(title, mode, route, signal).then((response) => {
    if (typeof response.text !== "string" || !response.text.trim()) throw new Error("empty");
    const result = { text: response.text.trim() };
    titleResults.set(key, result);
    window.dispatchEvent(new CustomEvent("svega-title-translation", { detail: key }));
    return result;
  }).finally(() => {
    if (titleRequests.get(key) === request) {
      titleRequests.delete(key);
      titleControllers.delete(key);
    }
  });
  titleRequests.set(key, request);
  return request;
}
export function useTitleTranslation({ title, mode, route, enabled, queued = false }) {
  const key = titleCacheKey(mode, route, title);
  const [result, setResult] = useState(() => titleResults.get(key));
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (queued) {
      setResult(titleResults.get(key));
      const update = (event) => {
        if (event.detail === key) setResult(titleResults.get(key));
      };
      window.addEventListener("svega-title-translation", update);
      return () => window.removeEventListener("svega-title-translation", update);
    }
    if (!enabled || !title || !route?.provider || !route?.model || titleResults.has(key)) {
      setResult(titleResults.get(key));
      setBusy(false);
      return;
    }
    const controller = new AbortController();
    let current = true;
    setBusy(true);
    sharedTitleRequest(title, mode, route, controller.signal)
      .then((value) => { if (current) setResult(value); })
      .catch(() => {
        if (current && !controller.signal.aborted) setResult({ error: true });
      })
      .finally(() => {
        if (current) setBusy(false);
      });
    return () => {
      current = false;
      controller.abort();
    };
  }, [enabled, title, mode, route, key, attempt, queued]);
  const retry = () => {
    titleResults.delete(key);
    setResult(undefined);
    setAttempt((value) => value + 1);
  };
  return { result, busy, retry, key };
}
export function TitleTranslation({ title, mode, route, enabled, queued = false, source = title, asTitle = false }) {
  const { result, busy, retry } = useTitleTranslation({ title, mode, route, enabled, queued });
  if (asTitle) return <span>{enabled && result?.text ? result.text : source}</span>;
  if (!enabled || !title) return null;
  if (result?.error) return <small className="title-translation">翻訳できませんでした · <button className="link" onClick={retry}>再試行</button></small>;
  if (busy) return <small className="title-translation pending" aria-hidden="true" />;
  return null;
}
function retrySlot(failed, running, retried) {
  if (running) return retried ? { state: "retrying", count: retried } : failed ? { state: "blocked", count: failed } : null;
  return failed ? { state: "ready", count: failed } : retried ? { state: "resolved", count: retried } : null;
}
export function ListTitleTranslations({ tasks, route, enabled, children }) {
  const [failures, setFailures] = useState([]);
  const [retry, setRetry] = useState(0);
  const [remaining, setRemaining] = useState(0);
  const [retried, setRetried] = useState(0);
  const phase = useRef("idle");
  const titles = [...new Set(tasks.map(sourceTitle).filter(Boolean))];
  const routeKey = JSON.stringify(route);
  useEffect(() => {
    const retrying = phase.current === "retry";
    const pending = enabled && route?.provider && route?.model ? titles.filter((title) => !titleResults.has(titleCacheKey("list", route, title))) : [];
    phase.current = pending.length ? "running" : "idle";
    if (!retrying) setFailures([]);
    setRetried(retrying ? pending.length : 0);
    setRemaining(pending.length);
    if (!pending.length) return undefined;
    const controller = new AbortController();
    let next = 0;
    async function worker() {
      while (next < pending.length && !controller.signal.aborted) {
        const title = pending[next++];
        let failed = false;
        try { await sharedTitleRequest(title, "list", route, controller.signal); }
        catch { failed = true; }
        if (controller.signal.aborted) return;
        setFailures((current) => {
          const rest = current.filter((item) => item !== title);
          return failed ? [...rest, title] : rest;
        });
        setRemaining((value) => Math.max(0, value - 1));
      }
    }
    Promise.all(Array.from({ length: Math.min(3, pending.length) }, worker)).then(() => {
      if (!controller.signal.aborted) phase.current = "idle";
    });
    return () => {
      controller.abort();
      for (const title of pending) {
        const key = titleCacheKey("list", route, title);
        if (titleControllers.has(key)) {
          titleRequests.delete(key);
          titleControllers.delete(key);
        }
      }
    };
  }, [enabled, routeKey, titles.join("\u0000"), retry]);
  const failed = failures.filter((title) => titles.includes(title));
  const retryFailed = () => {
    if (phase.current !== "idle" || !failed.some((title) => !cachedTitleTranslation("list", route, title))) return;
    phase.current = "retry";
    setRetry((value) => value + 1);
  };
  if (typeof children === "function") return children({ remaining, failed: failed.length, failedTitles: failed, retry: retryFailed, retrySlot: retrySlot(failed.length, remaining > 0, retried) });
  return <>
    {failed.length > 0 && <div className="title-translation-batch" role="status">{failed.length} 件のタイトルを翻訳できませんでした <button className="link" onClick={retryFailed}>再試行</button></div>}
  </>;
}
