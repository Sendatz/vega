import { liveHint, parseRefreshChoice, refreshLabel } from "../live-refresh.js";
import { useEffect, useId, useRef, useState } from "react";
import { BrainCircuit, Check, ExternalLink, KeyRound, Monitor, ShieldCheck, Target } from "lucide-react";
import { reasoningOptions } from "../../reasoning.mjs";
import { useApi, useApp } from "../app-context.jsx";
import {
  bodyModes, call, displayModes, displaySections, keyLinks, models, normalizeConfig, providerNames,
  remoteProviders, titleModes, useIntelligence,
} from "../Intelligence.jsx";
import { Badge, Segmented } from "../primitives.jsx";
import { carried, chapters, hrefFor, steps } from "../url-state.js";
import { zones } from "../format.js";

const scopes = {
  browser: "このブラウザー",
  repo: "このリポジトリ",
  server: "このサーバー（再起動まで）",
  env: "環境変数",
};

const icons = { display: Monitor, metrics: Target, ai: BrainCircuit, connections: KeyRound, privacy: ShieldCheck };

function Group({ title, children }) {
  const id = useId();
  return (
    <section className="setting-group" aria-labelledby={id}>
      <h3 id={id}>{title}</h3>
      <div className="setting-list">{children}</div>
    </section>
  );
}

function Row({ label, hint, children }) {
  return (
    <div className="setting-row">
      <div className="setting-label"><b>{label}</b>{hint && <small>{hint}</small>}</div>
      <div className="setting-control">{children}</div>
    </div>
  );
}

function Chapter({ title, scope, note, children }) {
  return (
    <section className="chapter" aria-labelledby="chapter-title" data-chapter>
      <header className="chapter-head">
        <h2 id="chapter-title" tabIndex={-1}>{title}</h2>
        {scope.map((s) => <Badge key={s} tone="scope">{scopes[s]}</Badge>)}
        {note && <p className="note">{note}</p>}
      </header>
      {children}
    </section>
  );
}

function Display() {
  const app = useApp();
  const { display, saveDisplay } = useIntelligence();
  return (
    <Chapter title="表示" scope={["browser"]} note="変更はすぐに反映され、このブラウザーだけに保存されます。">
      <Group title="外観と地域">
        <Row label="テーマ"><Segmented label="テーマ" value={app.theme} options={[["system", "システム"], ["light", "ライト"], ["dark", "ダーク"]]} onChange={app.setTheme} /></Row>
        <Row label="タスクの言語"><Segmented label="タスクの言語" value={app.japanese ? "ja" : "original"} options={[["ja", "日本語"], ["original", "原文"]]} onChange={(v) => app.setJapanese(v === "ja")} /></Row>
        <Row label="タイムゾーン"><Segmented label="タイムゾーン" value={app.zone} options={Object.entries(zones)} onChange={app.setTimezone} /></Row>
        <Row label="表の密度"><Segmented label="表の密度" value={app.density} options={[["standard", "標準"], ["compact", "コンパクト"]]} onChange={app.setDensity} /></Row>
      </Group>
      <Group title="データの更新">
        <Row label="既定の自動更新" hint={liveHint}>
          <select aria-label="既定の自動更新" value={app.interval} onChange={(e) => app.setInterval(parseRefreshChoice(e.target.value))}>
            {app.refreshChoices.map((v) => <option key={v} value={v}>{refreshLabel(v)}</option>)}
          </select>
        </Row>
      </Group>
      <Group title="タスク詳細の初期表示">
        {Object.entries(displaySections).map(([section, { label, fieldLabel, modes = displayModes }]) => (
          <Row key={section} label={fieldLabel ?? label}>
            <Segmented label={fieldLabel ?? label + "の初期表示"} value={display[section]} options={Object.entries(modes)} onChange={(value) => saveDisplay({ ...display, [section]: value })} />
          </Row>
        ))}
      </Group>
    </Chapter>
  );
}

function NumberField({ label, value, min, max, step = 1, onChange, suffix }) {
  const errorId = useId();
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const valid = (raw) => raw !== "" && Number(raw) >= min && Number(raw) <= max && (step !== 1 || Number.isInteger(Number(raw)));
  return (
    <span className="number-field">
      <input
        type="number" aria-label={label} value={text} min={min} max={max} step={step}
        aria-invalid={!valid(text)} aria-describedby={valid(text) ? undefined : errorId}
        onChange={(event) => {
          const raw = event.target.value;
          setText(raw);
          if (valid(raw)) onChange(Number(raw));
        }}
      />
      {suffix}
      {!valid(text) && <small role="alert" id={errorId}>{min}〜{max} の{step === 1 ? "整数" : "数値"}を入力してください。</small>}
    </span>
  );
}

export const fromServer = (s) => ({
  staleHours: s.staleMinutes / 60,
  targetPerDay: s.targetMergesPerDay,
  sloTarget: s.slo.ciTarget,
  sloWindowDays: s.slo.windowDays,
  defaultStep: s.defaultStep,
  notificationsEnabled: s.notificationsEnabled === true,
});
export const toServer = (m) => ({
  staleMinutes: Math.round(m.staleHours * 60),
  targetMergesPerDay: m.targetPerDay,
  slo: { ciTarget: m.sloTarget, windowDays: m.sloWindowDays },
  defaultStep: m.defaultStep,
  notificationsEnabled: m.notificationsEnabled,
});

export function Notices({ items = [] }) {
  return items.map((item) => (
    <p key={item.id} className={item.severity === "critical" ? "banner bad" : "banner"}>
      <b>{item.titleJa}</b> {item.detailJa} <a href={item.href}>確認する</a>
    </p>
  ));
}

function Metrics() {
  const app = useApp();
  const m = app.metrics;
  const [sync, setSync] = useState("local");
  const [saves, setSaves] = useState(0);
  const notifications = useApi("/api/v2/notifications", { saves }, { enabled: m.notificationsEnabled });
  const edited = useRef(false);
  useEffect(() => {
    const c = new AbortController();
    fetch("/api/v2/repo-settings", { signal: c.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((v) => {
        if (c.signal.aborted || !v?.slo) return;
        if (!edited.current) app.setMetrics(fromServer(v));
        setSync("server");
      })
      .catch(() => {});
    return () => c.abort();
  }, []);
  const change = (patch) => {
    edited.current = true;
    app.setMetrics(patch);
    fetch("/api/v2/repo-settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(toServer({ ...m, ...patch })) })
      .then((r) => {
        setSync(r.ok ? "server" : "local");
        setSaves((count) => count + 1);
      })
      .catch(() => setSync("local"));
  };
  return (
    <Chapter title="指標と目標" scope={["repo"]} note={sync === "server" ? "変更はすぐに反映され、サーバーにも保存されます。" : "変更はすぐに反映されます。現在はこのブラウザーに保存しています。"}>
      {m.notificationsEnabled && <Notices items={notifications.data?.items} />}
      <Group title="通知">
        <Row label="ローカル通知" hint="SLO の悪化や停滞をこの画面に表示します。"><Segmented label="ローカル通知" value={m.notificationsEnabled ? "on" : "off"} options={[["off", "オフ（既定）"], ["on", "オン"]]} onChange={(v) => change({ notificationsEnabled: v === "on" })} /></Row>
      </Group>
      <Group title="タスクの進捗">
        <Row label="滞留しきい値" hint="この時間を超えて同じ工程にあるタスクを「滞留」とします。"><NumberField label="滞留しきい値（時間）" value={m.staleHours} min={1} max={720} onChange={(v) => change({ staleHours: v })} suffix="時間" /></Row>
        <Row label="目標ペース" hint={"1 日 " + m.targetPerDay + " 件 = 30 日換算 " + (m.targetPerDay * 30).toLocaleString("ja-JP") + " 件"}><NumberField label="目標ペース（件/日）" value={m.targetPerDay} min={1} max={100000} onChange={(v) => change({ targetPerDay: v })} suffix="件 / 日" /></Row>
      </Group>
      <Group title="CI の品質">
        <Row label="CI 成功率の目標（SLO）"><NumberField label="CI SLO の目標" value={m.sloTarget} min={50} max={99.99} step={0.01} onChange={(v) => change({ sloTarget: v })} suffix="%" /></Row>
        <Row label="SLO の評価窓" hint="表示期間とは独立した固定の窓です。"><NumberField label="SLO の評価窓（日）" value={m.sloWindowDays} min={1} max={90} onChange={(v) => change({ sloWindowDays: v })} suffix="日" /></Row>
      </Group>
      <Group title="分析グラフ">
        <Row label="既定の粒度">
          <select aria-label="既定の粒度" value={m.defaultStep} onChange={(e) => change({ defaultStep: e.target.value })}>
            {steps.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </Row>
      </Group>
    </Chapter>
  );
}

function privacy(provider, name, active = true) {
  if (!active || !provider || provider === "off") return <Badge tone="neutral">オフ</Badge>;
  if (remoteProviders.includes(provider)) return <Badge tone="warn" title="API 利用料が発生する場合があります">{name} に外部送信</Badge>;
  return <Badge tone="good">端末内で処理</Badge>;
}

function savedRouteCopy(route) {
  const destination = "保存済みの " + providerNames[route.provider] + "（" + route.model + "）";
  return remoteProviders.includes(route.provider) ? destination + " に外部送信" : destination + " で端末内処理";
}

function scopeCopy(mode, titleTranslation, dirty) {
  const prefix = dirty ? "この対象を保存すると、" : "現在の保存済み対象では、";
  if (mode === "off") return prefix + "タイトル翻訳はオフです。一覧と詳細のタイトルを送信しません。";
  const detail = "詳細のタイトルは" + savedRouteCopy(titleTranslation.detail) + "します";
  if (mode === "detail") return prefix + "一覧は原文のままです。" + detail + "。";
  return prefix + "一覧と詳細でタイトルを翻訳します。一覧のタイトルは" + savedRouteCopy(titleTranslation.list) + "し、" + detail + "。";
}

function inactiveTitleCopy(label) {
  return "現在の保存済み対象では" + label + "のタイトルを送信しません。接続先とモデルは先に保存できます。行を保存しても、対象を保存するまで送信しません。";
}

function RouteFields({ label, route, onChange, allowOff = false }) {
  const { config } = useIntelligence();
  const { params } = useApp();
  const missingKey = remoteProviders.includes(route.provider) && config?.keyStatus?.[route.provider] === false;
  const connectionsHref = hrefFor({ chapter: "connections" }, { screen: "settings", params: carried(params) });
  const preset = models[route.provider] ?? [];
  const custom = route.provider !== "off" && (route.customModel || !preset.includes(route.model));
  const efforts = reasoningOptions(route.provider, route.model);
  const setProvider = (provider) => {
    const model = provider === "off" ? "" : provider === "apple" ? "apple-intelligence" : (models[provider] ?? [])[0] ?? "";
    onChange({ provider, model, effort: "default", customModel: false });
  };
  return (
    <div className="route-fields">
      <label>接続先
        <select aria-label={label + " 接続先"} value={route.provider} onChange={(e) => setProvider(e.target.value)}>
          {allowOff && <option value="off">オフ（追加モデルなし）</option>}
          {Object.entries(providerNames).filter(([k]) => allowOff ? k !== "apple" : true).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </label>
      {route.provider !== "apple" && route.provider !== "off" && (
        <>
          <label>モデル
            <select aria-label={label + " モデル"} value={custom ? "custom" : route.model} onChange={(e) => {
              if (e.target.value === "custom") onChange({ ...route, model: "", customModel: true });
              else onChange({ ...route, model: e.target.value, customModel: false, effort: reasoningOptions(route.provider, e.target.value).includes(route.effort) ? route.effort : "default" });
            }}>
              {preset.map((m) => <option key={m} value={m}>{m}</option>)}
              <option value="custom">モデル名を入力…</option>
            </select>
          </label>
          {custom && <label>モデル名<input aria-label={label + " モデル名"} maxLength={128} value={route.model} onChange={(e) => onChange({ ...route, model: e.target.value })} /></label>}
          {efforts.length > 0 && (
            <label>推論量
              <select aria-label={label + " の推論量"} value={efforts.includes(route.effort) ? route.effort : "default"} onChange={(e) => onChange({ ...route, effort: e.target.value })}>
                <option value="default">モデル既定</option>
                {efforts.map((v) => <option key={v} value={v}>{v}</option>)}
              </select>
            </label>
          )}
        </>
      )}
      {missingKey && (
        <div className="inactive-note" style={{ flexBasis: "100%" }}>
          <span role="status">{providerNames[route.provider]} のキーが未登録です。利用するにはキーを登録してください。</span>
          <div><a className="link" href={connectionsHref}>接続でキーを登録</a></div>
        </div>
      )}
      {route.provider === "off" && <p className="inactive-note">「集計のみ」では外部送信なしのローカルルールを使います。保存するとモデル設定は消去されます。オフでも利用可能な Apple Intelligence は使えます。</p>}
    </div>
  );
}

function payloadOf(config, patch = {}) {
  const base = {
    summary: config.summary,
    translation: config.translation,
    askProvider: config.askProvider,
    askModel: config.askProvider === "off" ? "" : config.askModel,
    askEffort: config.askEffort,
    titleTranslation: config.titleTranslation,
  };
  return { ...base, ...patch };
}

function useSaver() {
  const { config, setConfig } = useIntelligence();
  const [state, setState] = useState({ key: null, status: "idle" });
  async function save(key, patch) {
    setState({ key, status: "saving" });
    try {
      const data = normalizeConfig(await call("settings", payloadOf(config, patch)));
      setConfig((current) => ({ taskAsk: current?.taskAsk, ...data }));
      setState({ key, status: "saved" });
      return true;
    } catch {
      setState({ key, status: "error" });
      return false;
    }
  }
  return [state, save];
}

function AiRow({ id, title, hint, summary, dirty, state, onSave, onDiscard, children }) {
  const mine = state.key === id ? state.status : "idle";
  const unavailable = !dirty || state.status === "saving";
  const fields = useRef(null);
  return (
    <section className="ai-row" aria-label={title} data-ai-row={id}>
      <div className="ai-row-head">
        <div className="setting-label"><b>{title}</b>{hint && <small>{hint}</small>}</div>
        {summary}
      </div>
      <fieldset ref={fields} disabled={mine === "saving"}>{children}</fieldset>
      <div className="row-actions" style={{ flexWrap: "wrap" }}>
        {onDiscard && dirty && (
          <button type="button" className="ghost" disabled={mine === "saving"} aria-label={title + " の変更を破棄"} onClick={() => {
            fields.current.querySelector("select").focus();
            onDiscard();
          }}>変更を破棄</button>
        )}
        <button type="button" className={unavailable ? "ghost" : "primary"} aria-disabled={unavailable} tabIndex={unavailable ? -1 : undefined}
          onClick={() => { if (!unavailable) onSave(); }} aria-label={title + " を保存"}>
          <Check size={14} />{mine === "saving" ? "保存中…" : "保存"}
        </button>
        <span className="row-status" role="status">{mine === "saved" && !dirty ? "保存しました" : mine === "error" ? "保存できませんでした。接続先とモデルを確認してください。" : dirty ? "未保存" : ""}</span>
      </div>
    </section>
  );
}

function Ai({ active, saver }) {
  const { config } = useIntelligence();
  const [state, save] = saver;
  const scopeCopyId = useId();
  const [titleMode, setTitleMode] = useState(null);
  const [title, setTitle] = useState(null);
  const [detail, setDetail] = useState(null);
  const [bodySummary, setBodySummary] = useState(null);
  const [bodyTranslation, setBodyTranslation] = useState(null);
  const [ask, setAsk] = useState(null);
  if (!active) return null;
  if (!config) return <Chapter title="AI" scope={["repo"]}><p role="status">設定を読み込み中…</p></Chapter>;
  const mode = titleMode ?? config.titleTranslation.mode;
  const modeDirty = mode !== config.titleTranslation.mode;
  const t = title ?? config.titleTranslation.list;
  const d = detail ?? config.titleTranslation.detail;
  const s = bodySummary ?? config.summary;
  const tr = bodyTranslation ?? config.translation;
  const a = ask ?? { provider: config.askProvider, model: config.askModel, effort: config.askEffort };
  const same = (x, y) => JSON.stringify(x, (key, value) => key === "customModel" ? undefined : value) === JSON.stringify(y);
  const routeOf = (r) => ({ provider: r.provider, model: r.model.trim?.() ?? r.model, effort: r.effort || "default" });
  const bodyPayload = (r) => ({ mode: r.mode, ...routeOf(r) });
  return (
    <Chapter title="AI" scope={["repo"]} note="用途ごとに「保存」で反映します。外部の API を使うと料金が発生する場合があります。">
      <AiRow id="title-scope" title="タイトル翻訳の対象" hint="一覧と詳細のどちらでタイトルを翻訳するかを決めます。" summary={<Badge tone={mode === "off" ? "neutral" : "scope"}>{titleModes[mode]}</Badge>}
        dirty={modeDirty} state={state}
        onDiscard={() => setTitleMode(null)}
        onSave={() => save("title-scope", { titleTranslation: { mode, list: config.titleTranslation.list, detail: config.titleTranslation.detail } }).then((saved) => saved && setTitleMode(null))}>
        <Row label="対象"><select aria-label="タイトル翻訳の対象" aria-describedby={scopeCopyId} value={mode} onChange={(e) => setTitleMode(e.target.value)}>{Object.entries(titleModes).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Row>
        <p className="inactive-note" id={scopeCopyId}>{scopeCopy(mode, config.titleTranslation, modeDirty)}</p>
      </AiRow>
      <AiRow id="title-list" title="タイトル翻訳（一覧）" hint="一覧に表示するタイトルだけを送信します。" summary={privacy(t.provider, providerNames[t.provider], config.titleTranslation.mode === "list")}
        dirty={!same(t, config.titleTranslation.list)} state={state}
        onDiscard={() => setTitle(null)}
        onSave={() => save("title-list", { titleTranslation: { mode: config.titleTranslation.mode, list: routeOf(t), detail: config.titleTranslation.detail } }).then((saved) => saved && setTitle(null))}>
        {config.titleTranslation.mode !== "list" && <p className="inactive-note">{inactiveTitleCopy("一覧")}</p>}
        <RouteFields label="タイトル翻訳（一覧）" route={t} onChange={(r) => setTitle({ ...t, ...r })} />
      </AiRow>
      <AiRow id="title-detail" title="タイトル翻訳（詳細）" hint="詳細に表示する原題だけを送信します。" summary={privacy(d.provider, providerNames[d.provider], config.titleTranslation.mode !== "off")}
        dirty={!same(d, config.titleTranslation.detail)} state={state}
        onDiscard={() => setDetail(null)}
        onSave={() => save("title-detail", { titleTranslation: { mode: config.titleTranslation.mode, list: config.titleTranslation.list, detail: routeOf(d) } }).then((saved) => saved && setDetail(null))}>
        {config.titleTranslation.mode === "off" && <p className="inactive-note">{inactiveTitleCopy("詳細")}</p>}
        <RouteFields label="タイトル翻訳（詳細）" route={d} onChange={(r) => setDetail({ ...d, ...r })} />
      </AiRow>
      <AiRow id="body-summary" title="本文の要約" hint="タスクと関連 PR の本文を要約します。" summary={privacy(s.provider, providerNames[s.provider], s.mode !== "off")}
        dirty={!same(s, config.summary)} state={state}
        onDiscard={() => setBodySummary(null)}
        onSave={() => save("body-summary", { summary: bodyPayload(s) }).then((saved) => saved && setBodySummary(null))}>
        <Row label="実行方法"><select aria-label="本文の要約の実行方法" value={s.mode} onChange={(e) => setBodySummary({ ...s, mode: e.target.value })}>{Object.entries(bodyModes).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Row>
        {s.mode !== "off" ? (
          <RouteFields label="本文の要約" route={s} onChange={(r) => setBodySummary({ ...s, ...r })} />
        ) : (
          <p className="inactive-note">本文の要約は現在オフです。接続先とモデルは保存済みのまま保持されます。</p>
        )}
      </AiRow>
      <AiRow id="body-translation" title="本文の翻訳" hint="タスクと関連 PR の本文を翻訳します。" summary={privacy(tr.provider, providerNames[tr.provider], tr.mode !== "off")}
        dirty={!same(tr, config.translation)} state={state}
        onDiscard={() => setBodyTranslation(null)}
        onSave={() => save("body-translation", { translation: bodyPayload(tr) }).then((saved) => saved && setBodyTranslation(null))}>
        <Row label="実行方法"><select aria-label="本文の翻訳の実行方法" value={tr.mode} onChange={(e) => setBodyTranslation({ ...tr, mode: e.target.value })}>{Object.entries(bodyModes).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Row>
        {tr.mode !== "off" ? (
          <RouteFields label="本文の翻訳" route={tr} onChange={(r) => setBodyTranslation({ ...tr, ...r })} />
        ) : (
          <p className="inactive-note">本文の翻訳は現在オフです。接続先とモデルは保存済みのまま保持されます。</p>
        )}
      </AiRow>
      <AiRow id="ask" title="Ask Vega / タスク質問" hint="全体チャットやタスク質問で使う追加モデルを設定します。" summary={privacy(a.provider, providerNames[a.provider])}
        dirty={!same(a, { provider: config.askProvider, model: config.askModel, effort: config.askEffort })} state={state}
        onDiscard={() => setAsk(null)}
        onSave={() => save("ask", { askProvider: a.provider, askModel: a.provider === "off" ? "" : a.model.trim(), askEffort: a.effort }).then((saved) => saved && setAsk(null))}>
        <p>全体チャットとタスク質問では自由に質問できます。利用可能な Apple Intelligence と設定済みの Ollama は端末内で回答を生成します。「集計のみ」ではモデルを使わず開発指標に答えます。外部モデルはそれぞれのチャットのモデル欄で選びます。質問、直近のやり取り、送信設定で有効な参照データを選んだ接続先に送信します。開発データやタスク情報・作業履歴は既定で含まれます。関連 PR の本文はタスク質問で明示的に選んだ場合に含まれます。API 利用料が発生する場合があります。</p>
        <RouteFields label="Ask Vega" route={a} allowOff onChange={(r) => setAsk({ ...a, ...r })} />
      </AiRow>
    </Chapter>
  );
}

function Connections({ saver }) {
  const { config } = useIntelligence();
  const [state, save] = saver;
  const [drafts, setDrafts] = useState({});
  if (!config) return <Chapter title="接続" scope={["server"]}><p role="status">設定を読み込み中…</p></Chapter>;
  return (
    <Chapter title="接続" scope={["server", "env"]} note="接続先ごとに「保存」で反映します。キーはサーバーのメモリだけに保持されます。再起動後や削除後は環境変数のキーが使われます。">
      {remoteProviders.map((key) => {
        const registered = config.keyStatus?.[key];
        const draft = drafts[key] ?? "";
        return (
          <AiRow key={key} id={"key-" + key} title={providerNames[key] + " の接続"} state={state}
            summary={<Badge tone={registered ? "good" : "neutral"}><KeyRound size={12} />{registered ? "登録済み" : "未設定"}</Badge>}
            dirty={Boolean(draft.trim())}
            onSave={() => save("key-" + key, { keyChanges: { [key]: draft.trim() } }).then((saved) => saved && setDrafts((current) => ({ ...current, [key]: "" })))}>
            <div className="route-fields">
              <label>API キー
                <input type="password" autoComplete="off" spellCheck={false} aria-label={providerNames[key] + " の API キー"} placeholder={registered ? "変更するときだけ入力" : "任意 · 環境変数も使用できます"} value={draft} onChange={(e) => setDrafts({ ...drafts, [key]: e.target.value })} />
              </label>
              <a className="link" target="_blank" rel="noreferrer" href={keyLinks[key]}>キーの管理画面 <ExternalLink size={12} /></a>
              {registered && <button type="button" className="clear-provider-key" disabled={state.status === "saving"} onClick={() => save("key-" + key, { keyChanges: { [key]: null } })}>キーを削除</button>}
            </div>
          </AiRow>
        );
      })}
    </Chapter>
  );
}

function Privacy({ overview }) {
  const app = useApp();
  const { config } = useIntelligence();
  const meta = app.meta;
  const data = overview.data;
  const sends = [
    ["タイトル翻訳（一覧）", config?.titleTranslation?.mode === "list" ? config.titleTranslation.list.provider : null],
    ["タイトル翻訳（詳細）", config && ["list", "detail"].includes(config.titleTranslation.mode) ? config.titleTranslation.detail.provider : null],
    ["本文の要約", config?.summary?.mode !== "off" ? config?.summary?.provider : null],
    ["本文の AI 翻訳", config?.translation?.mode !== "off" ? config?.translation?.provider : null],
    ["Ask Vega", config?.askProvider !== "off" ? config?.askProvider : null],
  ];
  return (
    <Chapter title="データとプライバシー" scope={["server", "env"]} note="この章は読み取り専用です。">
      <section className="ai-row">
        <b>データソース</b>
        <dl className="facts">
          <div><dt>リポジトリ</dt><dd>{meta?.repo ?? data?.repo ?? "—"}</dd></div>
          <div><dt>同期元</dt><dd>{data ? (data.source === "github" ? "GitHub + ローカル" : "ローカルのみ") : "—"}</dd></div>
          <div><dt>最終同期</dt><dd>{meta?.syncedAt ? new Date(meta.syncedAt).toLocaleString("ja-JP") : "—"}</dd></div>
          <div><dt>オフライン状態</dt><dd>{data?.source === "github" ? "オンライン" : "GitHub に接続していません"}</dd></div>
          <div><dt>警告</dt><dd>{(meta?.warnings?.length ?? 0) + " 件"}</dd></div>
        </dl>
      </section>
      <section className="ai-row">
        <b>外部に送信する機能</b>
        <ul className="send-list">
          {sends.map(([name, provider]) => (
            <li key={name}><span>{name}</span>{provider && provider !== "off" ? (remoteProviders.includes(provider) ? <Badge tone="warn">{providerNames[provider]} に送信</Badge> : <Badge tone="good">端末内</Badge>) : <Badge tone="neutral">送信しない</Badge>}</li>
          ))}
        </ul>
        <p className="note">対象リポジトリへの書き込みはありません。キャッシュと設定は Vega のキャッシュ領域にのみ保存されます。</p>
      </section>
    </Chapter>
  );
}

export default function Settings({ overview }) {
  const app = useApp();
  const chapter = Object.hasOwn(chapters, app.params.get("chapter")) ? app.params.get("chapter") : "display";
  const saver = useSaver();
  const pane = useRef(null);
  const previous = useRef(chapter);
  useEffect(() => {
    if (previous.current !== chapter) {
      previous.current = chapter;
      pane.current.querySelector("h2").focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }
  }, [chapter]);
  const body = { display: <Display />, metrics: <Metrics />, connections: <Connections saver={saver} />, privacy: <Privacy overview={overview} /> }[chapter];
  return (
    <div className="screen settings-screen">
      <header className="screen-head"><h1>設定</h1></header>
      <nav className="settings-nav" aria-label="設定の章">
        {Object.entries(chapters).map(([key, label]) => {
          const Icon = icons[key];
          return (
            <a key={key} href={hrefFor({ chapter: key }, { screen: "settings", params: carried(app.params) })} aria-current={chapter === key ? "page" : undefined}>
              <Icon size={18} aria-hidden="true" />{label}
            </a>
          );
        })}
      </nav>
      <div className="settings-pane" ref={pane}><Ai active={chapter === "ai"} saver={saver} />{body}</div>
    </div>
  );
}
