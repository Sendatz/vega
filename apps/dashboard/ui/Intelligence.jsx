import Markdown from "./components/Markdown.jsx";
import { useState, useEffect, createContext, useContext } from "react";
import { Sparkles, Languages, CircleAlert } from "lucide-react";
import { getObjectPref, setPref } from "./prefs.js";

const Context = createContext(null);
const providers = {
  apple: "Apple Intelligence",
  ollama: "Ollama",
  openai: "OpenAI API",
  claude: "Claude API",
  gemini: "Gemini API",
};
export { providers as providerNames };
export const models = {
  apple: ["apple-intelligence"],
  ollama: ["qwen3:4b", "gemma3:4b", "llama3.2"],
  openai: ["gpt-5.4-nano", "gpt-5.4-mini", "gpt-4.1-mini", "gpt-4.1-nano"],
  claude: ["claude-haiku-5-5", "claude-sonnet-5-5"],
  gemini: ["gemini-3.1-flash-lite", "gemini-3.8-flash", "gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon"],
};
export const remoteProviders = ["openai", "claude", "gemini"];
export const bodyModes = { off: "オフ", manual: "手動", auto: "自動" };
export const displayModes = { expanded: "展開", collapsed: "折りたたむ" };
export const historyOrderModes = { newest: "新しい順", oldest: "古い順" };
export const displaySections = {
  summary: { label: "やさしい要約", defaultValue: "expanded" },
  task: { label: "タスクの内容", defaultValue: "expanded" },
  pr: { label: "関連 PR の内容", defaultValue: "collapsed" },
  historyOrder: { label: "作業履歴", fieldLabel: "作業履歴の並び順", defaultValue: "newest", modes: historyOrderModes },
};

function readDisplay() {
  const saved = getObjectPref("drawerDisplay");
  return {
    ...Object.fromEntries(Object.entries(displaySections).map(([section, { defaultValue, modes = displayModes }]) => [
      section,
      Object.hasOwn(modes, saved[section]) ? saved[section] : defaultValue,
    ])),
  };
}

export const titleModes = {
  off: "オフ",
  detail: "一覧は原文・詳細で翻訳",
  list: "一覧と詳細で翻訳",
};
export const keyLinks = {
  openai: "https://platform.openai.com/api-keys",
  claude: "https://console.anthropic.com/settings/keys",
  gemini: "https://aistudio.google.com/app/apikey",
};
const localRoute = () => ({ provider: "ollama", model: "qwen3:8b", effort: "default" });
function bodyRoute(config, operation, fallback) {
  const value = config[operation];
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const provider = providers[value.provider] ? value.provider : fallback.provider;
    return {
      mode: bodyModes[value.mode] ? value.mode : "off",
      provider,
      model: typeof value.model === "string" && value.model ? value.model : provider === "apple" ? "apple-intelligence" : fallback.model,
      effort: typeof value.effort === "string" ? value.effort : "default",
    };
  }
  const provider = providers[config.provider] ? config.provider : fallback.provider;
  return {
    mode: bodyModes[value] ? value : "off",
    provider,
    model: provider === "apple" ? "apple-intelligence" : typeof config.model === "string" && config.model ? config.model : fallback.model,
    effort: typeof config.effort === "string" ? config.effort : "default",
  };
}
export function normalizeConfig(config) {
  const fallback = localRoute();
  const { provider, model, effort, summary, translation, ...rest } = config;
  const titleTranslation = config.titleTranslation || {
    mode: "off",
    list: { ...fallback },
    detail: { ...fallback },
  };
  return {
    ...rest,
    askProvider: config.askProvider || "off",
    askModel: config.askModel || "",
    askEffort: config.askEffort || "default",
    summary: bodyRoute(config, "summary", fallback),
    translation: bodyRoute(config, "translation", fallback),
    titleTranslation: {
      mode: titleModes[titleTranslation.mode] ? titleTranslation.mode : "off",
      list: { ...fallback, ...titleTranslation.list },
      detail: { ...fallback, ...titleTranslation.detail },
    },
  };
}
export async function call(path, input, signal) {
  const res = await fetch("/api/" + path, {
    signal,
    ...(input
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input),
        }
      : {}),
  });
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}
export function Intelligence({ children }) {
  const [config, setConfig] = useState();
  const [display, setDisplay] = useState(readDisplay);
  const saveDisplay = (next) => {
    setPref("drawerDisplay", next);
    setDisplay(next);
  };
  const [loadError, setLoadError] = useState(false);
  const load = () => {
    setConfig(undefined);
    setLoadError(false);
    const c = new AbortController();
    call("settings", null, c.signal)
      .then((data) => setConfig(normalizeConfig(data)))
      .catch(() => {
        if (!c.signal.aborted) {
          setConfig(null);
          setLoadError(true);
        }
      });
    return () => c.abort();
  };
  useEffect(() => load(), []);
  return (
    <Context.Provider value={{ config, setConfig, display, saveDisplay, load, loadError }}>
      {children}
    </Context.Provider>
  );
}

export function useIntelligence() {
  return useContext(Context);
}

export function generateBody(config, { kind, title, body, operation }, signal) {
  const route = config[operation];
  return call("generate", { provider: route.provider, model: route.model, mode: route.mode, kind, title, body, operation, effort: route.effort }, signal);
}

const generationErrors = {
  400: "生成できませんでした。対象の本文を確認してください。",
  409: "AI の設定が変更されました。ページを再読み込みしてください。",
  502: "AI の応答を取得できませんでした。接続先とモデルを確認してください。",
};

export function GenerationControl({ busy, text, error, retry, mode, operation = "translation", stored }) {
  const summary = operation === "summary";
  const name = summary ? "要約" : "翻訳";
  const mismatch = error === "409";
  const Icon = summary ? Sparkles : Languages;
  if (mode === "off" || (mode === "auto" && !busy && !error && !text)) return null;
  return <>
    <button type="button" className="inspector-content-action" aria-disabled={busy || Boolean(text)}
      onClick={() => { if (!busy && !text) mismatch ? window.location.reload() : retry(); }}>
      <Icon size={15} aria-hidden="true" />
      {busy ? name + "中…" : text ? name + "済み" : mismatch ? "再読み込み" : error ? "再試行" :
        summary ? "わかりやすく要約" : stored ? "AI で訳し直す" : "AI で翻訳"}
    </button>
    <span className="sr-only" role="status">{busy ? name + "を作成中…" : text ? name + "が完了しました。" : ""}</span>
    {!busy && error && <p className="generation-error" role="alert"><CircleAlert size={16} aria-hidden="true" />
      {generationErrors[error] || "生成できませんでした。接続を確認して再試行してください。"}
    </p>}
  </>;
}

function Result({ config, kind, title, body, operation, active = true, manualOnly = false, children }) {
  const route = config[operation];
  const mode = route.mode;
  const activation = manualOnly && mode === "auto" ? "manual" : mode;
  const [attempt, start] = useState(0);
  const [result, setResult] = useState();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!active || result?.text || (activation === "manual" && !attempt)) return;
    const c = new AbortController();
    setBusy(true);
    generateBody(config, { kind, title, body, operation }, c.signal)
      .then((data) => { if (!c.signal.aborted) setResult(typeof data.text === "string" && data.text.trim() ? data : { error: "502" }); })
      .catch((error) => { if (!c.signal.aborted) setResult({ error: error.message }); })
      .finally(() => { if (!c.signal.aborted) setBusy(false); });
    return () => c.abort();
  }, [attempt, mode, activation, kind, title, body, operation, route.provider, route.model, route.effort, active, result?.text]);
  function retry() {
    if (busy || result?.text || result?.error === "409") return;
    setBusy(true);
    start((value) => value + 1);
  }
  const state = { text: result?.text, busy, error: result?.error, retry, mode: activation };
  if (children) return children(state);
  return <div className="ai-result">
    <div className="inspector-content-actions"><GenerationControl {...state} operation={operation} /></div>
    {result?.text && <>{kind !== "task" && <strong>やさしい要約</strong>}<Markdown text={result.text} /></>}
  </div>;
}

export function Analysis({ kind, title, body = "", active = true }) {
  const { config } = useContext(Context);
  if (!config || !title || !body.trim() || config.summary.mode === "off") return null;
  return <section className="ai-block">{body.length > 16000 ? <p>本文が16,000文字を超えるため、この項目は生成できません。</p> : <Result key={JSON.stringify([kind, title, body, "summary", config.summary])} {...{ kind, title, body, config, active, operation: "summary" }} />}</section>;
}

export function InlineTranslation({ kind, title, body, enabled = true, active = true, children }) {
  const { config } = useContext(Context);
  const review = kind === "review";
  if (!config || !enabled || config.translation.mode === "off" || !body?.trim() || body.length > 16000 || (!review && !title))
    return children?.({ mode: "off" }) ?? null;
  return <Result key={JSON.stringify([kind, title, body, "translation", config.translation])} kind={kind} title={title} body={body} config={config} operation="translation" active={active} manualOnly={review} children={children} />;
}
