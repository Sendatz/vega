import Markdown from "../components/Markdown.jsx";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, ExternalLink, History, Info, X } from "lucide-react";
import { classifyHistoryGate } from "../../gate-evidence.mjs";
import { useApp, useApi, rangeParams } from "../app-context.jsx";
import { ciNames, duration, exactTime, number, stageName, taskStageNames, time, zoneName } from "../format.js";
import { Analysis, InlineTranslation, historyOrderModes, useIntelligence } from "../Intelligence.jsx";
import { PullRequestBody } from "../PullRequest.jsx";
import TranslationContent from "./TranslationContent.jsx";
import TaskAskThread from "../TaskAsk.jsx";
import { GateLabels } from "../components/Badges.jsx";
import { sourceTitle, useTitleTranslation } from "../components/TitleTranslation.jsx";
import { Popover, Segmented, focusablesIn } from "../primitives.jsx";
import { excerpt } from "../excerpt.js";
import { currentState, navigate } from "../url-state.js";

const testPattern = /test:unit|test:integration|test:browser/i;

function historyLabel(event, task) {
  if (event.cause === "gate" && event.to === "in-progress") {
    const evidence = event.note ?? (event === task.history?.at(-1) ? task.lastGate?.failing?.join(", ") : "");
    return testPattern.test(evidence) ? "テスト失敗" : "チェック失敗";
  }
  if (event.cause === "verdict" && event.to === "stopped") return "レビュー差し戻し上限で停止";
  if (event.cause === "verdict" && event.to === "in-progress") return "レビュー差し戻し";
  if (event.cause === "observed" && event.note === "checks stale") return "チェック無効化を確認";
  if (event.cause === "observed" && event.from === "review-passed" && event.to === "in-progress") return "レビュー状態の無効化を確認";
  if (event.to === "in-progress" && ["repro", "observed"].includes(event.cause)) return "変更を検出";
  if (event.to === "review-passed") return "マージ待ち";
  if (event.to === "checks-passed") return "レビュー待ち";
  return stageName(event.to);
}
const isReviewReturn = (event) => event?.cause === "verdict" && ["in-progress", "stopped"].includes(event.to);
function reviewComment(event, stop) {
  const raw = event.noteOriginal || (event.to === "stopped" ? stop?.note : null) || event.note;
  return typeof raw === "string" && raw.trim() && raw.trim() !== "retry-limit-reached" ? raw : "";
}

function ReviewComment({ raw, local, japanese, generate = true }) {
  return (
    <InlineTranslation kind="review" title="" body={raw} enabled={japanese && generate}>
      {(translation) => (
        <TranslationContent original={raw} stored={japanese && local} label="レビューコメントの言語" translation={translation}>
          {(body) => <Markdown className="task-history-reason" text={body} />}
        </TranslationContent>
      )}
    </InlineTranslation>
  );
}

const stageColor = (stage) => `var(--stage-${stage}, var(--stage-created))`;

function Gantt({ spans }) {
  const data = spans.filter((s) => s.minutes != null && s.minutes >= 0);
  const total = data.reduce((sum, s) => sum + s.minutes, 0);
  if (!data.length || total <= 0) return <p className="secondary">工程別の所要時間を計測できません。</p>;
  return (
    <div className="gantt" role="img" aria-label="工程別の滞在時間">
      <div className="gantt-bar">
        {data.map((span, i) => (
          <span
            key={i}
            style={{ flexGrow: Math.max(span.minutes, total * 0.015), background: stageColor(span.stage) }}
            title={stageName(span.stage) + " " + duration(span.minutes)}
          />
        ))}
      </div>
      <ul className="gantt-legend">
        {data.map((span, i) => (
          <li key={i}>
            <i style={{ background: stageColor(span.stage) }} />
            {stageName(span.stage)}
            <b>{duration(span.minutes)}</b>
            {span.to === null && <small>進行中</small>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function TimeValue({ value, children }) {
  if (!value) return <>—</>;
  return <time dateTime={new Date(value).toISOString()} title={exactTime(value)}>{children ?? time(value)}</time>;
}

function statusAction(task, repo) {
  if (!/^[-\w.]+\/[-\w.]+$/.test(repo)) return null;
  if (task.active && Number.isSafeInteger(task.parentPr) && task.parentPr > 0)
    return { href: `https://github.com/${repo}/pull/${task.parentPr}`, label: "依存 PR を開く" };
  if (!Number.isSafeInteger(task.pr) || task.pr <= 0) return null;
  if (task.ci === "failure") return { href: `https://github.com/${repo}/pull/${task.pr}/checks`, label: "CI の結果を開く" };
  return { href: `https://github.com/${repo}/pull/${task.pr}`, label: "PR を開く" };
}

function FactGroup({ label, rows }) {
  return (
    <div className="fact-group">
      <h4>{label}</h4>
      <dl className="fact-list">
        {rows.map(([term, value]) => (
          <div key={term}><dt>{term}</dt><dd>{value}</dd></div>
        ))}
      </dl>
    </div>
  );
}

function Summary({ task, japanese, repo }) {
  const { display, saveDisplay } = useIntelligence();
  const prOnly = task.stage === "merged" && task.id?.startsWith("pr-");
  const history = [...(task.history ?? [])];
  if (task.createdAt && !history.some((r) => r.cause === "add")) history.unshift({ at: task.createdAt, to: "created", cause: "add" });
  if (task.mergedAt && !history.some((r) => r.to === "merged")) history.push({ at: task.mergedAt, to: "merged", cause: "land" });
  const newestFirst = [...history].sort((a, b) => b.at - a.at);
  const latest = newestFirst[0];
  const rows = display.historyOrder === "oldest" ? [...newestFirst].reverse() : newestFirst;
  const latestReview = isReviewReturn(latest);
  const latestComment = latestReview ? reviewComment(latest, task.stop) : "";
  const currentGate = latest?.cause === "gate" && latest.to === "in-progress";
  const gate = currentGate ? classifyHistoryGate(latest, task.lastGate) : { labels: [], reasons: [] };
  const status = () => {
    if (task.stage === "merged") return "マージ済み";
    if (task.stage === "stopped") return task.stop?.reason === "retry-limit-reached" ? "レビュー差し戻し上限で停止" : "停止";
    if (latest?.cause === "verdict" && latest.to === "in-progress") return "レビュー差し戻し";
    if (currentGate) return (task.lastGate?.failing ?? []).some((c) => testPattern.test(c)) ? "テスト失敗" : "チェック失敗";
    if (task.stage === "in-progress" && latest?.to === "in-progress") return taskStageNames[task.stage] + " · 変更を検出";
    return Object.hasOwn(taskStageNames, task.stage) ? taskStageNames[task.stage] : stageName(task.stage);
  };
  const statusText = status();
  const reason = latest?.noteJa && japanese ? latest.noteJa
    : (latest?.noteOriginal || latest?.note) ?? (currentGate ? task.lastGate?.failing?.join(", ") : null) ?? (task.stage === "stopped" ? task.stop?.note || task.stop?.reason : null);
  const priorityReason = reason ?? null;
  const informativeReason = priorityReason && priorityReason !== statusText ? priorityReason : null;
  const verdict = task.verdict;
  const gist = excerpt((japanese && task.descriptionJa) || task.description);
  const runMinutes = task.activeRun?.startedAt ? Math.max(0, (Date.now() - task.activeRun.startedAt) / 60000) : null;
  const timeParts = [
    runMinutes != null ? "実行 " + duration(runMinutes) : null,
  ].filter(Boolean);
  const action = statusAction(task, repo);
  const prFacts = [
    ...(task.prMinutes != null ? [["PR 所要時間", duration(task.prMinutes)]] : []),
    ...(task.mergedAt ? [["マージ日時", <TimeValue value={task.mergedAt} />]] : []),
    ...(task.ci && task.ci !== "failure" ? [["CI", ciNames[task.ci] ?? task.ci]] : []),
  ];
  const factGroups = [
    ["進行", [
      ["現工程", duration(task.stageMinutes)],
      ["総経過", duration(task.totalMinutes)],
      ["サイクルタイム", duration(task.minutes)],
      ["PR 所要時間", duration(task.prMinutes)],
      ["レビュー差し戻し", number(task.failures, " 回")],
    ]],
    ["担当", [
      ["担当", task.owner ?? "—"],
      ["モデル", task.model ?? "—"],
    ]],
    ["日時", [
      ["作成", <TimeValue value={task.createdAt} />],
      ["最終更新", <TimeValue value={task.at} />],
    ]],
  ];
  const callout = (
    <div className="task-current-status priority-context">
      <div className="status-callout-head">
        <div className="inspector-status-labels">
          <strong>{statusText}</strong>
          {task.stage === "merged" && task.ci === "failure" && <strong className="inspector-ci-warning">マージ後 CI 失敗</strong>}
        </div>
        {!prOnly && <small title={exactTime(latest?.at ?? task.at)}>{timeParts.length ? timeParts.join(" · ") : <TimeValue value={latest?.at ?? task.at} />}</small>}
      </div>
      {currentGate && <GateLabels task={{ ...task, currentGate, gateLabels: gate.labels, gateReasons: gate.reasons }} />}
      {latestReview
        ? latestComment && <ReviewComment raw={latestComment} local={latest.noteJa} japanese={japanese} />
        : informativeReason && <p>{informativeReason}</p>}
      {action && <a className="status-action" href={action.href} target="_blank" rel="noreferrer">{action.label}<ExternalLink size={13} aria-hidden="true" /></a>}
    </div>
  );
  if (prOnly) return <>{callout}{prFacts.length > 0 && <FactGroup label="PR 情報" rows={prFacts} />}</>;
  return (
    <>
      {callout}
      {gist && <section className="summary-gist" aria-label="要旨"><h3>要旨</h3><p className="excerpt">{gist}</p></section>}
      {verdict && (
        <p className="verdict-line">
          <b>最新の判定</b> {verdict.decision} · {verdict.verifierId ?? "—"} <small>{exactTime(verdict.recordedAt)}</small>
        </p>
      )}
      <section aria-label="工程別の所要時間">
        <h3>工程別の所要時間</h3>
        <Gantt spans={task.stageDurations ?? []} />
      </section>
      <section className="task-facts" aria-label="タスク情報">
        <h3>タスク情報</h3>
        {factGroups.map(([label, groupRows]) => <FactGroup key={label} label={label} rows={groupRows} />)}
      </section>
      <section aria-label="作業履歴">
        <div className="task-history-header">
          <h3 className="task-history-heading"><History size={16} />作業履歴 <small>{zoneName()}</small></h3>
          <button
            type="button"
            className="tool"
            onClick={() => saveDisplay({ ...display, historyOrder: display.historyOrder === "oldest" ? "newest" : "oldest" })}
            title="並び順を切り替え"
          >
            {display.historyOrder === "oldest" ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            {historyOrderModes[display.historyOrder]}
          </button>
        </div>
        {rows.length ? (
          <ol className="history">
            {rows.map((event) => {
              const review = isReviewReturn(event);
              const raw = review ? reviewComment(event, event === latest ? task.stop : undefined) : "";
              const lastGate = event === task.history?.at(-1) && task.lastGate ? task.lastGate : undefined;
              const classification = classifyHistoryGate(event, lastGate);
              return (
                <li key={history.indexOf(event)}>
                  {event.cause === "gate" && <GateLabels task={{ currentGate: event.to === "in-progress", gateLabels: classification.labels, gateReasons: classification.reasons }} />}
                  <strong>{historyLabel(event, task)}</strong>
                  <small>{exactTime(event.at)}</small>
                  {review ? raw && <ReviewComment raw={raw} local={event.noteJa} japanese={japanese} generate={event !== latest} /> : (
                    <>
                      {(event.note || (event.cause === "gate" && lastGate?.failing)) && (
                        <Markdown className="task-history-reason" text={(japanese && event.noteJa?.trim() ? event.noteJa : event.noteOriginal || event.note || lastGate?.failing?.join(", ")) || ""} />
                      )}
                    </>
                  )}
                </li>
              );
            })}
          </ol>
        ) : <p className="task-history-empty">作業履歴はありません</p>}
      </section>
    </>
  );
}

function Fold({ title, open: initial, onOpen, children }) {
  const [opened, setOpened] = useState(initial === "expanded");
  const toggle = (event) => {
    if (!event.currentTarget.open) return;
    setOpened(true);
    onOpen?.();
  };
  return (
    <details className="fold" open={initial === "expanded"} onToggle={toggle}>
      <summary>{title}<ChevronDown size={16} aria-hidden="true" /></summary>
      {opened && children}
    </details>
  );
}

function Content({ task, japanese }) {
  const { config, display } = useIntelligence();
  const body = task.contract || task.description || "";
  const title = task.originalTitle || task.title || task.id;
  const hasBody = !task.id?.startsWith("pr-");
  return (
    <>
      {hasBody && body.trim() && config?.summary.mode && config.summary.mode !== "off" && (
        <Fold title="やさしい要約" open={display.summary}>
          <Analysis kind="task" title={title} body={body} />
        </Fold>
      )}
      {hasBody && (
        <Fold title="タスクの内容" open={display.task}>
          <InlineTranslation kind="task" title={title} body={body} enabled={japanese}>
            {(translation) => (
              <div className="task-body">
                <TranslationContent original={body} stored={japanese && task.descriptionJa}
                  label="本文の言語" translation={translation}>
                  {(text) => <Markdown text={text?.trim() ? text : "詳細の記録がありません。"} />}
                </TranslationContent>
              </div>
            )}
          </InlineTranslation>
        </Fold>
      )}
      {Number.isSafeInteger(task.pr) && task.pr > 0 ? (
        <Fold title={`関連 PR #${task.pr} の内容`} open={display.pr}>
          <PullRequestBody number={task.pr} japanese={japanese} />
        </Fold>
      ) : !hasBody && <p className="note">このタスクには本文の記録がありません。</p>}
    </>
  );
}

const narrowQuery = "(max-width: 1199px)";

function useNarrow() {
  const [narrow, setNarrow] = useState(() => window.matchMedia(narrowQuery).matches);
  useEffect(() => {
    const media = window.matchMedia(narrowQuery);
    const change = () => setNarrow(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  return narrow;
}

function useFocusReturn(taskId, heading, narrow) {
  useEffect(() => {
    const row = `[data-task-id="${CSS.escape(taskId)}"]`;
    const opener = document.activeElement?.closest(row);
    const inspector = heading.current?.closest(".inspector");
    if (narrow) heading.current?.focus({ preventScroll: true });
    return () => {
      if (currentState().params.has("task")) return;
      const active = document.activeElement;
      if (active !== document.body && !inspector?.contains(active)) return;
      const target = opener?.isConnected ? opener : [...document.querySelectorAll(row)].find((el) => el.getClientRects().length);
      target?.focus({ preventScroll: true });
    };
  }, [taskId]);
}

function FullTitle({ heading, title }) {
  const [clipped, setClipped] = useState(false);
  useEffect(() => {
    const node = heading.current;
    const measure = () => setClipped(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [heading, title]);
  if (!clipped) return null;
  return <TitlePopover label="タイトル全文" className="inspector-full-title" align="start"
    trigger="タイトル全文" triggerClass="inspector-content-action" panelClass="inspector-title-panel">
    {(close) => <><p tabIndex={0}>{title}</p><button type="button" className="inspector-content-action" onClick={close}>タイトル全文を閉じる</button></>}
  </TitlePopover>;
}

function TitlePopover({ className, ...props }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  function closeOnEscape(event) {
    if (event.key !== "Escape" || !open) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    root.current?.querySelector("button")?.focus();
  }
  return (
    <div className={className} ref={root} onKeyDown={closeOnEscape}>
      <Popover {...props} open={open} onOpenChange={setOpen} />
    </div>
  );
}

function TranslationInfo() {
  return (
    <TitlePopover
      className="translation-info"
      label="翻訳情報"
      panelClass="translation-info-panel"
      triggerClass="translation-info-trigger"
      trigger={<><Info size={13} aria-hidden="true" /><span className="sr-only">翻訳情報</span></>}
    >
      <p>自動翻訳されたタイトルです。</p>
    </TitlePopover>
  );
}

function TitleSubline({ original, displayTitle, translation, enabled }) {
  const busy = enabled && translation.busy;
  const failed = enabled && !translation.busy && translation.result?.error;
  const differs = Boolean(original && displayTitle !== original);
  const machineTranslated = Boolean(translation.result?.text && translation.result.text === displayTitle && differs);
  return (
    <div className="title-subline">
      {busy && <span className="title-skeleton" aria-hidden="true" />}
      {failed && (
        <span className="title-error">翻訳できませんでした <button type="button" className="link" onClick={translation.retry}>再試行</button></span>
      )}
      {!busy && !failed && differs && (
        <>
          <details className="original-title" onKeyDown={(event) => {
            if (event.key !== "Escape" || !event.currentTarget.open) return;
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.open = false;
            event.currentTarget.querySelector("summary").focus();
          }}>
            <summary>原題</summary>
            <p tabIndex={0}>{original}</p>
          </details>
          {machineTranslated && <TranslationInfo />}
        </>
      )}
    </div>
  );
}

export default function Inspector({ taskId, repo }) {
  const app = useApp();
  const { config } = useIntelligence();
  const tab = ["content", "ask"].includes(app.params.get("pane")) ? app.params.get("pane") : "summary";
  const { data, status } = useApi("/api/v2/tasks/" + encodeURIComponent(taskId), rangeParams(app.range));
  const fresh = data && data.id === taskId;
  const task = useMemo(
    () =>
      fresh
        ? {
            ...data,
            originalTitle: data.title,
            contract: data.description,
            translated: app.japanese && !!data.descriptionJa,
            ciReason: undefined,
          }
        : null,
    [data, fresh, app.japanese],
  );
  const heading = useRef(null);
  const range = useMemo(() => {
    const now = Date.now();
    const r = app.range;
    return "minutes" in r ? { from: now - r.minutes * 60_000, to: now } : r;
  }, [app.range]);
  const close = () => navigate({ task: null, pane: null }, { replace: true });
  const narrow = useNarrow();
  const dialog = useRef(null);
  const [conversationActions, setConversationActions] = useState(null);
  useFocusReturn(taskId, heading, narrow);
  function trap(event) {
    if (!narrow) return;
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== "Tab") return;
    const items = [...dialog.current.querySelectorAll("summary"), ...focusablesIn(dialog.current)]
      .filter((item) => item.getClientRects().length && (item.localName === "summary" || item.tabIndex >= 0))
      .sort((a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
    if (!items.length) return;
    const first = items[0];
    const last = items.at(-1);
    if (event.shiftKey && (document.activeElement === first || document.activeElement === heading.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }
  const titleRoute = config?.titleTranslation?.detail;
  const showTitle = app.japanese && ["detail", "list"].includes(config?.titleTranslation?.mode);
  const original = task ? sourceTitle(task) : "";
  const titleTranslation = useTitleTranslation({
    title: original,
    mode: "detail",
    route: titleRoute,
    enabled: Boolean(task && showTitle && !taskId.startsWith("pr-")),
  });
  const fallbackTitle = task ? (app.japanese && task.titleJa) || original || task.id : status === "missing" ? "タスクが見つかりません" : "読み込み中…";
  const displayTitle = task ? (showTitle && titleTranslation.result?.text) || fallbackTitle : fallbackTitle;
  const repoValid = /^[-\w.]+\/[-\w.]+$/.test(repo);
  return (
    <>
    {narrow && <div className="inspector-scrim" aria-hidden="true" onClick={close} />}
    <aside className="inspector" aria-label="タスク詳細" data-open="true">
      <div
        className="inspector-dialog"
        ref={dialog}
        onKeyDown={trap}
        {...(narrow ? { role: "dialog", "aria-modal": "true", "aria-labelledby": "inspector-title" } : {})}
      >
      <div className="inspector-head">
        <div className="inspector-id">
          <div className="inspector-identity">
            <code>{taskId}</code>
            {task && Number.isSafeInteger(task.pr) && task.pr > 0 && (
              <>
                <span className="meta-separator" aria-hidden="true">·</span>
                {repoValid ? (
                  <a className="inspector-pr-link" href={`https://github.com/${repo}/pull/${task.pr}`} target="_blank" rel="noreferrer">PR #{task.pr}<ExternalLink size={12} aria-hidden="true" /></a>
                ) : <span>PR #{task.pr}</span>}
              </>
            )}
          </div>
          {task && <FullTitle heading={heading} title={displayTitle} />}
          <button type="button" className="icon close" aria-label="タスク詳細を閉じる" onClick={close}><X size={16} /></button>
        </div>
        <h2 ref={heading} id="inspector-title" tabIndex={-1}>{displayTitle}</h2>
        {task && !taskId.startsWith("pr-") && <TitleSubline original={original} displayTitle={displayTitle} translation={{ ...titleTranslation, retry: () => { heading.current?.focus(); titleTranslation.retry(); } }} enabled={showTitle} />}
        <div className="inspector-chat-nav">
          <Segmented
            label="タスク詳細のタブ"
            className="inspector-tabs"
            value={tab}
            options={[["summary", "状況"], ["content", "内容"], ["ask", "質問"]]}
            onChange={(value) => navigate({ pane: value === "summary" ? null : value }, { replace: true })}
          />
          {tab === "ask" && <div className="conversation-actions" ref={setConversationActions} />}
        </div>
      </div>
      <div className={"inspector-body " + tab}>
        {!task && status === "missing" && (
          <p className="note">このタスクは現在の取得範囲に見つかりません。期間を広げて再度お試しください。</p>
        )}
        {!task && status === "error" && <p role="alert" className="warn-line">タスクを取得できませんでした。</p>}
        {!task && (status === "loading") && <div className="loading"><div /><div /></div>}
        {task && tab === "summary" && <Summary task={task} japanese={app.japanese} repo={repo} />}
        {task && tab === "content" && <Content key={task.id} task={task} japanese={app.japanese} />}
        {task && (
          <div className="task-chat-slot" hidden={tab !== "ask"}>
            <TaskAskThread
              key={task.id + ":" + JSON.stringify(app.range)}
              task={task}
              actionsTarget={tab === "ask" ? conversationActions : null}
              range={{ from: range.from, to: range.to }}
              onSource={(pane) => navigate({ pane: pane === "summary" ? null : pane }, { replace: true })}
            />
          </div>
        )}
      </div>
      </div>
    </aside>
    </>
  );
}
