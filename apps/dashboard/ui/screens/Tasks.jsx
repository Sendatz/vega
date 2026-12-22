import { useLoadingHeight } from "../use-loading-height.js";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, Check, CircleCheck, CircleX, Clock3, Download, Languages, Link2, ListFilter, Search, X } from "lucide-react";
import { useApp } from "../app-context.jsx";
import { download, stamp, useAllTasks } from "../data.js";
import { csv } from "../export.mjs";
import { excerpt } from "../excerpt.js";
import { ciNames, duration, pct, stageOrder, taskStageNames, time } from "../format.js";
import { Empty, Panel, Popover, Segmented } from "../primitives.jsx";
import { getPref, getScoped, setPref, setScoped } from "../prefs.js";
import { taskColumns, reviewColumns, defaultTaskColumns, defaultReviewColumns, epoch, pageSizes, sortRows, cellText, cellTooltip } from "./task-columns.js";
import { carriedKeys, currentState, facetKeys, navigate, readFilters, attentionViews, primaryScopes, savedViews, taskViewPatch } from "../url-state.js";
import { ListTitleTranslations, TitleTranslation, cachedTitleTranslation, sourceTitle } from "../components/TitleTranslation.jsx";
import { CiTag, GateLabels, ParentPrLink, PrLink } from "../components/Badges.jsx";
import ScrollableTable from "../components/ScrollableTable.jsx";
import { useIntelligence } from "../Intelligence.jsx";
import "../task-reader.css";

const PAGE = 50;
const LANE_PAGE = 12;
const boardStageOrder = [...stageOrder, "merged", "stopped"];
const phoneBoardQuery = "(max-width: 719px)";
const narrowTaskColumnsQuery = "(max-width: 719px)";
const narrowTaskColumns = defaultTaskColumns.filter((key) => key !== "createdAt");
const facetLabels = {
  stage: "状態",
  ci: "CI",
  model: "モデル",
  kind: "種類",
  owner: "担当",
  gate: "原因",
};
const gateNames = { implementation: "実装起因", infrastructure: "インフラ起因" };

function facetValue(row, key) {
  if (key === "gate") return row.gateLabels?.length ? row.gateLabels : [];
  const value = row[key];
  return [value == null ? "unknown" : String(value)];
}
function facetText(key, value) {
  if (value === "unknown") return "不明";
  if (key === "stage") return Object.hasOwn(taskStageNames, value) ? taskStageNames[value] : value;
  if (key === "ci") return ciNames[value] ?? value;
  if (key === "gate") return gateNames[value] ?? value;
  return value;
}

export function matchesView(row, view, staleMinutes) {
  const config = savedViews[view];
  if (!config) return true;
  const f = config.filters ?? {};
  if (f.active !== undefined && row.active !== (f.active === "true")) return false;
  if (f.failed !== undefined && row.failures > 0 !== (f.failed === "true")) return false;
  if (f.ci && row.ci !== f.ci) return false;
  if (f.stage && row.stage !== f.stage) return false;
  if (config.stale && !(row.active && row.stageMinutes != null && row.stageMinutes >= staleMinutes)) return false;
  return true;
}

export function filterRows(rows, filters, staleMinutes, extra = {}) {
  const needle = filters.q.trim().toLowerCase();
  return rows.filter((row) => {
    if (!matchesView(row, filters.view, staleMinutes) || !matchesView(row, filters.attention, staleMinutes)) return false;
    if (filters.failed && !(row.failures > 0)) return false;
    if (filters.ids?.length && !filters.ids.includes(row.id)) return false;
    for (const key of facetKeys) {
      const selected = filters.facets[key];
      if (selected?.length && !facetValue(row, key).some((v) => selected.includes(v))) return false;
    }
    if (needle) {
      const hay = [row.id, row.title, row.titleJa, row.model, row.owner, row.pr != null ? "#" + row.pr : "", extra[row.id]?.text, extra[row.id]?.translatedTitle]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

export function firstAttempts(rows) {
  const first = new Map();
  for (const row of rows) {
    if (Number(row.attempt) !== 1) continue;
    const key = row.id + "\u0000" + row.jobId;
    const seen = first.get(key);
    const current = epoch(row.at);
    const previous = epoch(seen?.at);
    if (!seen || (Number.isFinite(current) && (!Number.isFinite(previous) || current < previous))) first.set(key, row);
  }
  return [...first.values()];
}

function viewLabel(key, staleHours) {
  return key === "stale" ? staleHours + "時間以上滞留" : savedViews[key].label;
}

function FilterPanel({ attempts, options, filters }) {
  const keys = attempts ? ["model"] : facetKeys;
  const toggle = (name, value) => {
    const selected = filters.facets[name] ?? (
      name === "stage" && savedViews[filters.view].filters?.stage ? [filters.view] : []
    );
    const next = selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value];
    navigate({
      ["f." + name]: next.length ? next.join(",") : null,
      task: null,
      ...(name === "stage" && { view: null, attention: filters.attention === "stale" ? null : filters.attention }),
    });
  };
  return (
    <div className="filter-groups">
      {keys.map((name) => (
        <fieldset key={name} className="filter-group" data-facet={name} aria-label={facetLabels[name]}>
          <legend>{facetLabels[name]}</legend>
          <ul className="facet-options">
            {(options[name] ?? []).length === 0 && <li className="secondary">候補なし</li>}
            {(options[name] ?? []).map(([value, n]) => (
              <li key={value}>
                <label>
                  <input type="checkbox" checked={(filters.facets[name] ?? (name === "stage" && savedViews[filters.view].filters?.stage ? [filters.view] : [])).includes(value)} onChange={() => toggle(name, value)} />
                  <span>{facetText(name, value)}</span>
                  <small>{n}</small>
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
      ))}
      {!attempts && (
        <fieldset className="filter-group" aria-label="レビュー">
          <legend>レビュー</legend>
          <ul className="facet-options">
            <li>
              <label>
                <input type="checkbox" checked={filters.failed} onChange={() => navigate({ failed: filters.failed ? null : "true", task: null })} />
                <span>差し戻しあり</span>
              </label>
            </li>
          </ul>
        </fieldset>
      )}
      {attempts && (
        <fieldset className="filter-group" aria-label="試行">
          <legend>試行</legend>
          <ul className="facet-options">
            <li>
              <label>
                <input type="checkbox" checked={filters.first} onChange={() => navigate({ first: filters.first ? null : "true", task: null })} />
                <span>初回試行のみ</span>
              </label>
            </li>
          </ul>
        </fieldset>
      )}
    </div>
  );
}

function ActiveFilters({ filters, attempts }) {
  const chips = [];
  for (const key of attempts ? ["model"] : facetKeys)
    for (const value of filters.facets[key] ?? []) {
      const rest = filters.facets[key].filter((v) => v !== value);
      chips.push(["f." + key + value, facetLabels[key] + ": " + facetText(key, value), { ["f." + key]: rest.length ? rest.join(",") : null }]);
    }
  if (!attempts && filters.failed) chips.push(["failed", "差し戻しあり", { failed: null }]);
  if (attempts && filters.first) chips.push(["first", "初回試行のみ", { first: null }]);
  if (attempts && filters.passed) chips.push(["passed", filters.passed === "true" ? "合格のみ" : "不合格のみ", { passed: null }]);
  if (filters.ids.length) chips.push(["ids", "対象タスク " + filters.ids.length + " 件", { ids: null }]);
  if (filters.q) chips.push(["q", "検索: " + filters.q, { q: null }]);
  if (!chips.length) return null;
  return (
    <div className="active-filters" role="group" aria-label="適用中の条件">
      {chips.map(([key, label, patch]) => (
        <span key={key} className="filter-chip">
          <Check size={14} aria-hidden="true" />
          {label}
          <button type="button" aria-label={label + " を外す"} onClick={() => navigate({ ...patch, task: null })}><X size={14} aria-hidden="true" /></button>
        </span>
      ))}
      <button type="button" className="link clear" onClick={() => navigate({ ...Object.fromEntries(facetKeys.map((k) => ["f." + k, null])), q: null, ids: null, failed: null, view: null, attention: null, passed: null, first: null, task: null })}>条件をクリア</button>
    </div>
  );
}

function sortControl(name, sort, onSort) {
  const [current, dir] = (sort ?? "at:desc").split(":");
  const active = current === name;
  return {
    active,
    dir,
    Icon: !active ? ArrowUpDown : dir === "asc" ? ArrowUp : ArrowDown,
    toggle: () => onSort(name + (active && dir === "desc" ? ":asc" : ":desc")),
  };
}

function SortHeader({ name, label, sort, onSort, className = "" }) {
  const { active, dir, Icon, toggle } = sortControl(name, sort, onSort);
  return (
    <th aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : "none"} className={className}>
      <button type="button" aria-label={label + "で並び替え"} onClick={toggle}>
        <span className="th-full">{label}</span>
        <Icon size={13} aria-hidden="true" />
      </button>
    </th>
  );
}

function rowStatus(row) {
  if (row.stage === "merged") return { label: taskStageNames["merged"], tone: "good", Icon: CircleCheck };
  if (row.stage === "stopped") return { label: taskStageNames["stopped"], tone: "bad", Icon: CircleX };
  if (row.stage === "review-passed") return { label: taskStageNames["review-passed"], tone: "good", Icon: CircleCheck };
  if (row.stage === "checks-passed") return { label: taskStageNames["checks-passed"], tone: "warn", Icon: Clock3 };
  if (row.stage === "in-progress") return { label: taskStageNames["in-progress"], tone: "active", Icon: Clock3 };
  return { label: facetText("stage", row.stage ?? "unknown"), tone: "neutral", Icon: Clock3 };
}

function StatusCell({ row }) {
  const status = rowStatus(row);
  return (
    <span className="status-pills">
      <span className={"row-status " + status.tone}>
        <status.Icon size={13} aria-hidden="true" />
        {status.label}
      </span>
      {row.stage === "merged" && row.ci === "failure" && <span className="row-status bad">マージ後 CI 失敗</span>}
      {row.failures > 0 && <span className="review-count" title="レビュー差し戻し">差し戻し {row.failures}</span>}
    </span>
  );
}

function Pager({ total, shown, pageSize, onMore }) {
  if (total <= shown) return null;
  return (
    <button type="button" className="more" onClick={onMore}>
      さらに {Math.min(pageSize, total - shown)} 件を表示（残り {total - shown} 件）
    </button>
  );
}

function boardLanes(rows) {
  const groups = new Map(boardStageOrder.map((stage) => [stage, []]));
  for (const row of rows) {
    const stage = row.stage ?? "unknown";
    if (!groups.has(stage)) groups.set(stage, []);
    groups.get(stage).push(row);
  }
  return [...groups].filter(([, items]) => items.length);
}

function BoardCard({ row, selected, japanese, titleRoute, translate, originalTitles, staleMinutes }) {
  const original = sourceTitle(row);
  const fallback = (japanese && row.titleJa) || original;
  const stale = row.active && row.stageMinutes != null && row.stageMinutes >= staleMinutes;
  return (
    <button type="button" className="board-card" data-task-id={row.id} data-task-row={row.id}
      aria-current={selected === row.id ? "true" : undefined} onClick={() => navigate({ task: row.id })}>
      <span className="board-card-meta">{row.id}{stale && <span className="board-stale">滞留</span>}</span>
      <span className="board-card-title">
        {originalTitles ? original : <TitleTranslation title={original} mode="list" route={titleRoute} enabled={translate} queued source={fallback} asTitle />}
      </span>
      {row.stage === "merged" && row.ci === "failure" && <StatusCell row={row} />}
      <span className="board-card-times">
        {row.stage === "merged" ? (
          <>
            <span>マージ <b>{time(row.mergedAt)}</b></span>
            {row.pr != null && <span>PR <b>#{row.pr}</b></span>}
          </>
        ) : (
          <>
            <span>現工程 <b>{duration(row.stageMinutes)}</b></span>
            <span>総経過 <b>{duration(row.totalMinutes)}</b></span>
          </>
        )}
      </span>
    </button>
  );
}

function TaskBoard({ lanes, visible, onMore, pending, failed, unsearched, ...cardProps }) {
  const track = useRef(null);
  const navigation = useRef(null);
  const [overflowing, setOverflowing] = useState(false);
  useLayoutEffect(() => {
    const node = track.current;
    if (!node) return;
    const measure = () => setOverflowing(node.scrollWidth > node.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [lanes]);
  const [current, setCurrent] = useState(null);
  const stage = lanes.some(([key]) => key === current) ? current : lanes[0]?.[0];
  useLayoutEffect(() => {
    if (current === stage || !stage) return;
    const initial = matchMedia(phoneBoardQuery).matches && lanes.some(([key]) => key === "in-progress")
      ? "in-progress" : stage;
    moveTo(initial, false);
  }, [lanes, current, stage]);
  function restoreLaneTop(node) {
    const top = node.getBoundingClientRect().top;
    const navigationBottom = navigation.current?.getBoundingClientRect().bottom;
    if (navigationBottom == null) return;
    if (top < navigationBottom) window.scrollBy({ top: top - navigationBottom });
  }
  function moveTo(key, restoreTop = true) {
    const node = track.current;
    if (!node) return;
    const lane = [...node.children].find((item) => item.dataset.stage === key);
    if (lane) {
      node.scrollLeft += lane.getBoundingClientRect().left - node.getBoundingClientRect().left;
      if (restoreTop) restoreLaneTop(node);
    }
    setCurrent(key);
  }
  function activeLane(node) {
    const left = node.getBoundingClientRect().left;
    return [...node.children].find((item) => {
      const bounds = item.getBoundingClientRect();
      return bounds.right > left && bounds.left - left < bounds.width / 2;
    });
  }
  function syncLane(event) {
    const node = event.currentTarget;
    if (matchMedia(phoneBoardQuery).matches) {
      const lane = activeLane(node);
      if (lane) setCurrent(lane.dataset.stage);
      return;
    }
    const viewport = node.getBoundingClientRect();
    const visibleStages = [...node.children].filter((item) => {
      const bounds = item.getBoundingClientRect();
      return bounds.left >= viewport.left - 1 && bounds.right <= viewport.right + 1;
    }).map((item) => item.dataset.stage);
    if (visibleStages.length) {
      setCurrent((selected) => visibleStages.includes(selected) ? selected : visibleStages[0]);
    }
  }
  function revealShortLane(event) {
    if (!matchMedia(phoneBoardQuery).matches || lanes.length < 2) return;
    const node = event.currentTarget;
    const lane = activeLane(node);
    const navigationBottom = navigation.current?.getBoundingClientRect().bottom;
    if (lane && navigationBottom != null && lane.getBoundingClientRect().bottom <= navigationBottom) {
      restoreLaneTop(node);
    }
  }
  const card = (row) => <BoardCard key={row.id} row={row} {...cardProps} />;
  return (
    <>
      {lanes.length > 1 && overflowing && (
        <div className="board-navigation" ref={navigation}>
          <label htmlFor="board-lane-picker">表示する列</label>
          <select id="board-lane-picker" value={stage} onChange={(event) => moveTo(event.target.value)}>
            {lanes.map(([key, items]) => <option key={key} value={key}>{rowStatus({ stage: key }).label}（{items.length} 件）</option>)}
          </select>
        </div>
      )}
      {lanes.length > 0 && (
        <div className="board-track" data-multiple={lanes.length > 1} ref={track} onScroll={syncLane} onScrollEnd={revealShortLane} role="group" aria-label="タスクのカンバン">
          {lanes.map(([key, items], index) => {
            const { label, tone, Icon } = rowStatus({ stage: key });
            const heading = "board-lane-" + index;
            return (
              <section className="board-lane" data-stage={key} key={key} aria-labelledby={heading}>
                <h2 id={heading}><span className={"row-status " + tone}><Icon size={15} aria-hidden="true" />{label}</span>{" "}<span className="board-count">{items.length}<span className="sr-only"> 件</span></span></h2>
                {visible[index].map(card)}
                <Pager total={items.length} shown={visible[index].length} pageSize={LANE_PAGE} onMore={() => onMore(key)} />
              </section>
            );
          })}
        </div>
      )}
      {lanes.length === 0 && <Empty>{unsearched ? "原題と翻訳済みのタイトルに一致するタスクはありません。" : "条件に合うタスクはありません。"}</Empty>}
      {[[pending, "翻訳待ちの候補"], [failed, "翻訳できなかった候補"]].map(([items, label]) => items.length > 0 && (
        <section className="board-candidates" key={label} aria-label={label}>
          <h2>{label} {items.length} 件</h2>
          {items.map(card)}
        </section>
      ))}
    </>
  );
}

function MetaSeparator({ className = "" }) {
  return <span className={"meta-separator " + className} aria-hidden="true">·</span>;
}

function TaskTable({ rows, totalRows, pending, failed, unsearched, selected, japanese, config, density, sort, onSort, columns, expanded, repo, showOriginalTitles }) {
  const titleRoute = config?.titleTranslation?.list;
  const showTitleTranslation = japanese && config?.titleTranslation?.mode === "list";
  const taskRow = (row) => {
    const original = sourceTitle(row);
    const readerTitle = japanese && row.titleJa ? row.titleJa : original;
    const fallback = showOriginalTitles ? original : readerTitle;
    const translatedTitle = !showOriginalTitles && showTitleTranslation ? cachedTitleTranslation("list", titleRoute, original) : undefined;
    const visibleTitle = translatedTitle ?? fallback;
    return (
      <tr key={row.id} aria-selected={selected === row.id} data-task-row={row.id} className={selected === row.id ? "selected" : ""}>
        {columns.map((column) => <td key={column.key} className={columnClass(column.key)} title={cellTooltip(column, row)}>
          {column.key === "title" ? (
            <button
              type="button"
              className="task-name"
              data-task-id={row.id}
              aria-label={visibleTitle + "、" + row.id + (row.pr != null ? "、PR #" + row.pr : "")}
              onClick={() => navigate({ task: row.id })}
            >
              <span className="task-title">
                {showOriginalTitles ? original : <TitleTranslation title={original} mode="list" route={titleRoute} enabled={showTitleTranslation} queued source={fallback} asTitle />}
              </span>
              <small className="task-identifiers">
                <span className="task-id-text">{row.id}</span>
                {row.pr != null && <><MetaSeparator /><span className="pr-identity">PR #{row.pr}</span></>}
                {row.owner && <><MetaSeparator className="owner-separator" /><span className="owner-meta">{row.owner}</span></>}
                {row.model && <><MetaSeparator className="model-separator" /><span className="model-meta">{row.model}</span></>}
              </small>
            </button>
          ) : column.key === "stage" ? <StatusCell row={row} /> : column.key === "stageMinutes" || column.key === "totalMinutes" ? (
            <span className={column.key === "stageMinutes" ? "elapsed-value" : "total-value"}>{cellText(column, row)}</span>
          ) : column.key === "pr" ? <PrLink task={row} repo={repo} />
            : column.key === "parentPr" && repo ? <ParentPrLink task={row} repo={repo} />
            : column.key === "ci" ? <CiTag state={row.ci} />
            : column.key === "gateLabels" ? <GateLabels task={row} />
            : cellText(column, row)}
        </td>)}
      </tr>
    );
  };
  return (
    <>
      <ScrollableTable>
        <table className={"data-table task-table task-list-table " + density + (expanded ? " expanded-columns" : "")} aria-label="タスク一覧">
          <ColumnHeaders columns={columns} sort={sort} onSort={onSort} />
          <tbody>{rows.map(taskRow)}</tbody>
          {[[pending, "翻訳待ちの候補", ""], [failed, "翻訳できなかった候補", " failed-candidates"]].map(([candidates, label, className]) => candidates.length > 0 && (
            <tbody key={label} className={"search-candidates" + className}>
              <tr>
                <th scope="rowgroup"><span>{label} {candidates.length} 件</span></th>
                {columns.slice(1).map(({ key }) => <td key={key} className={columnClass(key)} aria-hidden="true" />)}
              </tr>
              {candidates.map(taskRow)}
            </tbody>
          ))}
        </table>
      </ScrollableTable>
      {totalRows === 0 && pending.length === 0 && failed.length === 0 && <Empty>{unsearched ? "原題と翻訳済みのタイトルに一致するタスクはありません。" : "条件に合うタスクはありません。"}</Empty>}
    </>
  );
}

function columnClass(key) {
  return {
    title: "cell-task", createdAt: "col-created", stage: "col-status",
    stageMinutes: "num col-elapsed", totalMinutes: "num col-total", at: "col-updated", id: "col-run",
    jobId: "col-job", attempt: "num col-attempt", passed: "col-result",
  }[key] ?? "col-detail";
}

function ColumnHeaders({ columns, sort, onSort }) {
  return <thead><tr>{columns.map(({ key, label }) => (
    <SortHeader key={key} name={key} label={label} sort={sort} onSort={onSort} className={columnClass(key)} />
  ))}</tr></thead>;
}

function AttemptTable({ rows, totalRows, selected, density, columns, sort, onSort, japanese }) {
  return (
    <>
      <ScrollableTable>
        <table className={"data-table task-table review-table expanded-columns " + density} aria-label="レビュー試行">
          <ColumnHeaders columns={columns} sort={sort} onSort={onSort} />
          <tbody>
            {rows.map((row, i) => (
              <tr key={i} data-task-row={row.id} aria-selected={selected === row.id} className={selected === row.id ? "selected" : ""}>
                {columns.map((column) => (
                  <td key={column.key} className={columnClass(column.key)} title={cellTooltip(column, row)}>
                    {column.key === "id" ? (
                      <button type="button" className="task-name" data-task-id={row.id} onClick={() => navigate({ task: row.id })}><span className="task-title">{row.id}</span></button>
                    ) : column.key === "passed" ? (
                      <span className={"pill " + (row.passed ? "good" : "bad")}>{row.passed ? "合格" : "不合格"}</span>
                    ) : column.key === "title" && japanese && row.task?.titleJa ? row.task.titleJa : cellText(column, row)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollableTable>
      {totalRows === 0 && <Empty>条件に合うレビュー試行はありません。</Empty>}
    </>
  );
}

const phoneListQuery = "(max-width: 539px)";
const compactSortLabels = {
  prMinutes: "PR所要",
};
const narrowSortLabels = {
  createdAt: "作成",
  mergedAt: "マージ",
  minutes: "周期",
  failures: "差戻し",
};

function PageSize({ value, onChange }) {
  return <select aria-label="表示件数" value={value} onChange={(event) => onChange({ pageSize: Number(event.target.value) })}>
    {pageSizes.map((size) => <option key={size} value={size}>{size} 件ずつ</option>)}
  </select>;
}

function ListControls({ board, columns, visible, sort, pageSize, onSort, onChange, attempts }) {
  const [phone, setPhone] = useState(() => matchMedia(phoneListQuery).matches);
  useEffect(() => {
    const media = matchMedia(phoneListQuery);
    const update = () => setPhone(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  return (
    <div className="task-list-controls">
      <select aria-label="並び順" value={sort} onChange={(e) => onSort(e.target.value)}>
        {columns.map(({ key, label }) => {
          const date = ["at", "createdAt", "mergedAt"].includes(key);
          return (
            <optgroup key={key} label={label}>
              {["asc", "desc"].map((direction) => {
                const ascending = direction === "asc";
                const order = date ? (ascending ? "古い順" : "新しい順") : (ascending ? "昇順" : "降順");
                const fullLabel = label + "の" + order;
                const caption = ((!attempts && narrowSortLabels[key]) || compactSortLabels[key] || label) + (ascending ? " ↑" : " ↓");
                return <option key={direction} value={key + ":" + direction} aria-label={fullLabel}>{phone ? caption : fullLabel}</option>;
              })}
            </optgroup>
          );
        })}
      </select>
      {!board && <>
        <Popover label="表示する列" triggerClass="chip" trigger="表示列" panelClass="task-column-panel">
          {columns.slice(1).map(({ key, label }) => (
            <label key={key}>
              <input type="checkbox" checked={visible.includes(key)} onChange={() => onChange({
                columns: visible.includes(key) ? visible.filter((value) => value !== key) : [...visible, key],
              })} />
              {label}
            </label>
          ))}
        </Popover>
        {attempts && <PageSize value={pageSize} onChange={onChange} />}
      </>}
    </div>
  );
}

function isPlainTaskList(params) {
  return [...params.keys()].every((key) => carriedKeys.includes(key));
}

export default function Tasks({ overview }) {
  const app = useApp();
  const { config } = useIntelligence();
  const locationFilters = useMemo(() => readFilters(app.params), [app.params]);
  const restoreReviewList = isPlainTaskList(app.params) &&
    !history.state?.continuedTaskList && getPref("taskListTarget") === "attempts";
  const filters = restoreReviewList ? { ...locationFilters, target: "attempts" } : locationFilters;
  const attempts = filters.target === "attempts";
  const list = useAllTasks(filters.target, { ids: filters.ids });
  const size = useLoadingHeight(list.status === "loading");
  const definitions = attempts ? reviewColumns : taskColumns;
  const [narrow, setNarrow] = useState(() => matchMedia(narrowTaskColumnsQuery).matches);
  useEffect(() => {
    const media = matchMedia(narrowTaskColumnsQuery);
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const defaults = attempts ? defaultReviewColumns : narrow ? narrowTaskColumns : defaultTaskColumns;
  const [preferences, setPreferences] = useState(() => ({
    tasks: getScoped("taskLists", "tasks"),
    attempts: getScoped("taskLists", "attempts"),
  }));
  const preference = preferences[filters.target] ?? {};
  const board = !attempts && preference.layout === "board";
  const columnKeys = Array.isArray(preference.columns)
    ? [...new Set([
      ...preference.columns.map((key) => key === "elapsed" ? "stageMinutes" : key),
      ...(attempts || preference.durationColumns ? [] : ["totalMinutes"]),
    ])]
    : defaults;
  const columns = definitions.filter(({ key }, index) => index === 0 || columnKeys.includes(key));
  const expanded = columns.some(({ key }) => !defaults.includes(key)) ||
    (columnKeys !== defaults && columnKeys.includes("createdAt")) ||
    (columnKeys.includes("at") && !columnKeys.some((key) => key === "stageMinutes" || key === "totalMinutes"));
  const pageSize = pageSizes.includes(preference.pageSize) ? preference.pageSize : PAGE;
  const changePreferences = (patch) => {
    const next = { ...preference, ...patch, ...(!attempts && patch.columns ? { durationColumns: true } : {}) };
    setScoped("taskLists", filters.target, next);
    setPreferences({ ...preferences, [filters.target]: next });
  };
  function selectTarget(target) {
    setPref("taskListTarget", target);
    navigate({ target, view: null, attention: null, "f.stage": null, passed: null, first: null, task: null, sort: null });
  }

  useLayoutEffect(() => {
    const keepTaskList = () => {
      const { screen, params } = currentState();
      if (screen === "tasks" && isPlainTaskList(params)) {
        history.replaceState({ ...history.state, continuedTaskList: true }, "");
      }
    };
    window.addEventListener("vega:navigate", keepTaskList, true);
    return () => window.removeEventListener("vega:navigate", keepTaskList, true);
  }, []);

  useLayoutEffect(() => {
    if (restoreReviewList) navigate({ target: "attempts" }, { replace: true });
  }, [restoreReviewList]);
  const [copied, setCopied] = useState(false);
  const query = filters.q;
  const setQuery = (value) => navigate({ q: value || null, task: null }, { replace: true });
  const [showOriginalTitles, setShowOriginalTitles] = useState(() => getPref("showOriginalTaskTitles") === true);
  function toggleOriginalTitles() {
    setPref("showOriginalTaskTitles", !showOriginalTitles);
    setShowOriginalTitles(!showOriginalTitles);
  }
  const [translationTick, setTranslationTick] = useState(0);
  const requestedSort = String(app.params.get("sort") ?? preference.sort ?? "at:desc").replace(/^elapsed:/, "stageMinutes:");
  const [sortKey, direction, extra] = String(requestedSort).split(":");
  const validSort = definitions.find(({ key }) => key === sortKey);
  const sort = validSort && ["asc", "desc"].includes(direction) && extra === undefined ? requestedSort : "at:desc";
  const sortColumn = definitions.find(({ key }) => key === sort.split(":")[0]);
  function selectSort(value) {
    changePreferences({ sort: value });
    navigate({ sort: value }, { replace: true });
  }
  const staleMinutes = app.metrics.staleHours * 60;
  useEffect(() => {
    const update = () => setTranslationTick((value) => value + 1);
    window.addEventListener("svega-title-translation", update);
    return () => window.removeEventListener("svega-title-translation", update);
  }, []);

  const base = useMemo(() => attempts ? list.items : list.items.filter(
    (row) => row.stage !== "merged" || row.inWindow !== false || filters.ids.includes(row.id),
  ), [attempts, list.items, filters.ids.join()]);
  const titleRoute = config?.titleTranslation?.list;
  const showTitleTranslation = app.japanese && config?.titleTranslation?.mode === "list";
  const searchText = useMemo(() => {
    const map = {};
    for (const row of overview.current?.explore.rows ?? []) {
      const source = (app.japanese && row.descriptionJa) || row.description;
      map[row.id] = { text: excerpt(source) };
    }
    for (const row of base) {
      map[row.id] = {
        ...map[row.id],
        translatedTitle: showTitleTranslation ? cachedTitleTranslation("list", titleRoute, sourceTitle(row)) : undefined,
      };
    }
    return map;
  }, [overview.current, app.japanese, base, showTitleTranslation, titleRoute, translationTick]);

  const associatedTasks = useMemo(
    () => new Map((overview.current?.explore.rows ?? []).map((row) => [row.id, row])),
    [overview.current],
  );
  const { rows, unsearched } = useMemo(() => {
    const sorted = (items) => sortRows(items, sortColumn, sort.endsWith(":asc") ? "asc" : "desc");
    if (filters.target === "attempts") {
      const needle = filters.q.trim().toLowerCase();
      const matched = (filters.first ? firstAttempts(base) : base).map((row) => ({ ...row, task: associatedTasks.get(row.id) })).filter(
        (r) =>
          (filters.passed === "" || String(r.passed) === filters.passed) &&
          (!filters.ids.length || filters.ids.includes(r.id)) &&
          (!filters.facets.model?.length || filters.facets.model.includes(r.model ?? "unknown")) &&
          (!needle || [r.id, r.jobId, r.task?.title, r.task?.titleJa].join(" ").toLowerCase().includes(needle)),
      );
      return { rows: sorted(matched), unsearched: [] };
    }
    const candidates = filterRows(base, { ...filters, q: "" }, staleMinutes, searchText);
    const matched = sorted(filterRows(candidates, filters, staleMinutes, searchText));
    if (!showTitleTranslation || !filters.q.trim()) return { rows: matched, unsearched: [] };
    const found = new Set(matched);
    return {
      rows: matched,
      unsearched: sorted(candidates.filter((row) => !found.has(row) && sourceTitle(row) && searchText[row.id]?.translatedTitle === undefined)),
    };
  }, [base, filters.target, filters.view, filters.attention, filters.q, filters.failed, filters.passed, filters.first, filters.ids.join(), JSON.stringify(filters.facets), staleMinutes, sort, sortColumn, searchText, showTitleTranslation, associatedTasks]);

  const candidates = useMemo(() => attempts ? [] : filterRows(base, {
    ...filters, view: "all", attention: null, facets: { ...filters.facets, stage: undefined },
  }, staleMinutes, searchText), [attempts, base, filters, staleMinutes, searchText]);
  const statusCandidates = useMemo(() => candidates.filter((row) =>
    matchesView(row, filters.attention === "stale" ? null : filters.attention, staleMinutes)),
  [candidates, filters.attention, staleMinutes]);
  const viewCounts = Object.fromEntries([...primaryScopes, ...stageOrder].map((key) => [
    key, statusCandidates.filter((row) => matchesView(row, key, staleMinutes)).length,
  ]));
  const attentionCounts = Object.fromEntries(Object.keys(attentionViews).map((key) => [
    key, candidates.filter((row) => matchesView(row, key, staleMinutes) && (key === "stale" ||
      (matchesView(row, filters.view, staleMinutes) &&
        (!filters.facets.stage?.length || filters.facets.stage.includes(row.stage))))).length,
  ]));

  const options = useMemo(() => {
    const result = {};
    const source = filters.target === "attempts" ? { model: base } : Object.fromEntries(facetKeys.map((k) => [k, k === "stage" ? statusCandidates : base]));
    for (const [key, items] of Object.entries(source)) {
      const counts = new Map();
      for (const row of items) for (const v of facetValue(row, key)) counts.set(v, (counts.get(v) ?? 0) + 1);
      const sorted = [...counts].sort((a, b) => b[1] - a[1]);
      result[key] = key === "stage"
        ? [...boardStageOrder.map((stage) => [stage, counts.get(stage) ?? 0]),
            ...sorted.filter(([stage]) => !boardStageOrder.includes(stage))]
        : sorted;
    }
    return result;
  }, [base, filters.target, statusCandidates]);

  const boardKey = JSON.stringify([filters.view, filters.attention, filters.q, filters.failed, filters.facets, sort, app.range]);
  const lanes = useMemo(() => board ? boardLanes(rows) : [], [board, rows]);
  const [lanePages, setLanePages] = useState({ key: "", shown: new Map() });
  const visibleLanes = useMemo(() => lanes.map(([key, items]) =>
    items.slice(0, (lanePages.key === boardKey && lanePages.shown.get(key)) || LANE_PAGE)
  ), [lanes, lanePages, boardKey]);
  function showMore(key) {
    setLanePages((current) => {
      const shown = new Map(current.key === boardKey ? current.shown : []);
      shown.set(key, (shown.get(key) ?? LANE_PAGE) + LANE_PAGE);
      return { key: boardKey, shown };
    });
  }

  const selectView = (key) => navigate(taskViewPatch(key));
  const selectedId = app.params.get("task");
  useEffect(() => {
    function keys(event) {
      if (!selectedId || event.metaKey || event.ctrlKey || event.altKey) return;
      if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
      if (event.target.closest?.("input,textarea,select,[role=dialog],[role=radiogroup],[role=menu],[contenteditable]")) return;
      const navigable = board ? visibleLanes.find((items) => items.some(({ id }) => id === selectedId)) ?? [] : rows;
      const taskIds = [...new Set(navigable.map(({ id }) => id))];
      const index = taskIds.indexOf(selectedId);
      const next = taskIds[Math.max(0, Math.min(taskIds.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))];
      if (!next || next === selectedId) return;
      event.preventDefault();
      navigate({ task: next }, { replace: true });
      document.querySelector(`[data-task-row="${CSS.escape(next)}"]`)?.scrollIntoView({ block: "nearest" });
    }
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [rows, selectedId, board, visibleLanes]);

  const cohort = useMemo(() => {
    if (filters.target !== "attempts") return null;
    const passed = rows.filter((r) => r.passed).length;
    return { passRate: rows.length ? (passed * 100) / rows.length : null, tasks: new Set(rows.map((r) => r.id)).size };
  }, [rows, filters.target]);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      window.prompt("この表示のリンク", location.href);
    }
  }
  const resultTotal = attempts ? list.total : base.length;
  const filterCount = (attempts ? ["model"] : facetKeys).reduce((n, k) => n + (filters.facets[k]?.length ?? 0), 0) + (!attempts && filters.failed ? 1 : 0) + (attempts && filters.first ? 1 : 0);
  const resetKey = JSON.stringify([filters.target, filters.view, filters.attention, filters.q, filters.failed, filters.passed, filters.first, filters.ids, filters.facets, sort, pageSize]);
  const [shown, setShown] = useState(pageSize);
  useEffect(() => setShown(pageSize), [resetKey, pageSize]);
  const visibleRows = rows.slice(0, shown);
  const revealKey = JSON.stringify([filters.target, filters.view, filters.attention, filters.q, filters.failed, filters.facets]);
  const [reveal, setReveal] = useState({ key: "", ids: [] });
  const revealedIds = showTitleTranslation && reveal.key === revealKey ? reveal.ids : [];
  const pendingRows = unsearched.filter((row) => revealedIds.includes(row.id));
  const hiddenRows = unsearched.filter((row) => !revealedIds.includes(row.id));
  const revealedRows = base.filter((row) => revealedIds.includes(row.id));
  const coverage = useRef(null);
  const revealCandidates = () => {
    setReveal({ key: revealKey, ids: [...revealedIds, ...hiddenRows.slice(0, PAGE).map((row) => row.id)] });
    coverage.current?.focus();
  };
  return (
    <div {...size} className="screen tasks-screen">
      <h1 className="sr-only">タスク</h1>
      <div className="tasks-toolbar">
        <label className="search">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            aria-label="検索"
            placeholder={attempts ? "ID・ジョブ・タイトルで検索" : "ID・タイトル・PR で検索"}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query && <button type="button" className="clear-search ghost" aria-label="検索を消去" onClick={() => setQuery("")}><X size={14} /></button>}
        </label>
        {attempts && (
          <Segmented label="合否" value={filters.passed || "all"} options={[["all", "すべて"], ["true", "合格"], ["false", "不合格"]]} onChange={(v) => navigate({ passed: v === "all" ? null : v, task: null })} />
        )}
        <Popover
          label="絞り込み"
          className="filters"
          panelClass="filter-panel"
          triggerClass={"chip" + (filterCount ? " active" : "")}
          trigger={
            <>
              <ListFilter size={15} aria-hidden="true" />
              フィルター
              {filterCount > 0 && <span className="count">{filterCount}</span>}
            </>
          }
        >
          <FilterPanel attempts={attempts} options={options} filters={filters} />
        </Popover>
        <Segmented
          label="対象"
          className="target-switch"
          value={filters.target}
          options={[["tasks", "タスク"], ["attempts", "レビュー試行"]]}
          onChange={selectTarget}
        />
      </div>
      {!attempts && (
        <div className="task-scope">
          <div className="scope-buttons" role="group" aria-label="タスクの状態">
            {primaryScopes.map((key) => (
              <button type="button" key={key} aria-pressed={
                filters.facets.stage?.length > 1 ? false :
                  filters.view === key || (key === "open" && stageOrder.includes(filters.view))
              } onClick={() => selectView(key)}>
                <span>{savedViews[key].label}</span>{" "}
                <strong>{viewCounts[key] ?? 0}</strong>
              </button>
            ))}
          </div>
          <div className="scope-refinements">
            <select aria-label="工程" value={filters.facets.stage?.length > 1 ? "multiple" : stageOrder.includes(filters.view) ? filters.view : ""}
              onChange={(event) => selectView(event.target.value || "open")}>
              <option value="">工程を選択</option>
              {filters.facets.stage?.length > 1 && <option value="multiple" disabled>複数の状態</option>}
              {stageOrder.map((key) => (
                <option key={key} value={key} aria-label={savedViews[key].label + "（" + viewCounts[key] + " 件）"}>
                  {savedViews[key].label} {viewCounts[key]}
                </option>
              ))}
            </select>
            <select aria-label="要注意" value={filters.attention ?? ""} onChange={(event) => {
              const key = event.target.value;
              if (key) selectView(key);
              else navigate({ attention: null, view: filters.view === "all" ? null : filters.view, task: null });
            }}>
              <option value="">要注意条件なし</option>
              {Object.keys(attentionViews).map((key) => (
                <option key={key} value={key} aria-label={viewLabel(key, app.metrics.staleHours) + "（" + attentionCounts[key] + " 件）"}>
                  {key === "stale" ? "滞留 " + app.metrics.staleHours + "h+" : viewLabel(key, app.metrics.staleHours)} {attentionCounts[key]}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}
      <div className={"task-display-controls" + (attempts ? "" : " task-only-controls")}>
        <ListControls board={board} columns={definitions} visible={columnKeys} sort={sort} pageSize={pageSize} onSort={selectSort} onChange={changePreferences} attempts={attempts} />
        {!attempts && <Segmented label="表示形式" className="task-layout-switch" value={board ? "board" : "table"}
          options={[["table", "表"], ["board", "カンバン"]]} onChange={(layout) => changePreferences({ layout })} />}
      </div>
      <ActiveFilters filters={filters} attempts={attempts} />
      <ListTitleTranslations tasks={attempts ? [] : [...revealedRows, ...(board ? visibleLanes.flat() : visibleRows)]} route={titleRoute} enabled={showTitleTranslation}>
        {(titleBatch) => {
          const failedTitleSet = new Set(titleBatch.failedTitles ?? []);
          const failedRows = pendingRows.filter((row) => failedTitleSet.has(sourceTitle(row)));
          const waitingRows = pendingRows.filter((row) => !failedTitleSet.has(sourceTitle(row)));
          const unsearchedCount = Math.max(0, unsearched.length - failedRows.length);
          const retrySlot = attempts ? null : titleBatch.retrySlot;
          const failureCoverage = failedRows.length ? "候補 " + failedRows.length + " 件のタイトルを翻訳できませんでした。再試行すると訳題も検索できます。" : "";
          return (
            <Panel className="table-panel" aria-label="絞り込み結果">
              <div className="cohort-bar" role="status">
                <span className="cohort-summary">
                  <strong className="cohort-count">{rows.length} 件{resultTotal !== rows.length && " / " + resultTotal + " 件"}</strong>
                  {!attempts && !filters.q.trim() && <small>未完了は現在・マージは期間内</small>}
                </span>
                {unsearchedCount > 0 && <span className="search-unsearched">未翻訳 {unsearchedCount} 件は未検索</span>}
                {attempts && cohort && (
                  <>
                    <span>合格率 <b>{pct(cohort.passRate)}</b></span>
                    <span>対象タスク <b>{cohort.tasks} 件</b></span>
                  </>
                )}
                {retrySlot && (
                  <span className="title-batch-failure" data-retry-state={retrySlot.state}>タイトル {retrySlot.count} 件失敗 <button type="button" className="link" aria-disabled={retrySlot.state !== "ready"} onClick={titleBatch.retry}>{retrySlot.state === "retrying" ? "再試行中" : "再試行"}</button>{retrySlot.state === "resolved" && <span className="title-batch-resolved">再試行で {retrySlot.count} 件翻訳しました</span>}</span>
                )}
                <span className="cohort-tools">
                  {!attempts && showTitleTranslation && (
                    <button type="button" className="ghost original-toggle" aria-label="原題を表示" aria-pressed={showOriginalTitles} onClick={toggleOriginalTitles}>
                      <Languages size={15} aria-hidden="true" /><span>原題を表示</span>
                    </button>
                  )}
                  <button type="button" className="ghost" aria-label={copied ? "コピーしました" : "リンクをコピー"} onClick={copyLink}>{copied ? <Check size={15} aria-hidden="true" /> : <Link2 size={15} aria-hidden="true" />}<span>{copied ? "コピーしました" : "リンクをコピー"}</span></button>
                  <button type="button" className="ghost" aria-label="CSV" onClick={() => download("vega-" + (attempts ? "attempts" : "tasks") + "-" + stamp() + ".csv", csv(rows, attempts))}>
                    <Download size={15} aria-hidden="true" /><span>CSV</span>
                  </button>
                </span>
              </div>
              {!attempts && list.status === "ready" && !rows.length && (
                <p className="note">条件や期間を変えると結果が見つかることがあります。
                  <button type="button" className="link" onClick={() => navigate({
                    ...taskViewPatch("all"), attention: null, q: null, failed: null,
                    ...Object.fromEntries(facetKeys.map((key) => ["f." + key, null])),
                  })}>すべての条件をクリア</button>
                </p>
              )}
              {list.truncated && <p className="note">取得上限のため一部のタスクは含まれていません。</p>}
              {list.status === "error" && <p role="alert" className="warn-line">タスク一覧を取得できませんでした。</p>}
              {list.status === "loading" && !base.length ? (
                <div className="loading" style={{ padding: 16 }}><div /><div /><div /></div>
              ) : attempts ? (
                <AttemptTable rows={visibleRows} totalRows={rows.length} selected={selectedId} density={app.density} columns={columns} sort={sort} onSort={selectSort} japanese={app.japanese} />
              ) : board ? (
                <TaskBoard key={boardKey} lanes={lanes} visible={visibleLanes} onMore={showMore} pending={waitingRows} failed={failedRows}
                  unsearched={unsearched.length} selected={selectedId} japanese={app.japanese} titleRoute={titleRoute}
                  translate={showTitleTranslation} originalTitles={showOriginalTitles} staleMinutes={staleMinutes} />
              ) : (
                <TaskTable rows={visibleRows} totalRows={rows.length} pending={waitingRows} failed={failedRows} unsearched={unsearched.length} selected={selectedId} japanese={app.japanese} config={config} density={app.density} sort={sort} onSort={selectSort} columns={columns} expanded={expanded} repo={overview.data?.repo} showOriginalTitles={showOriginalTitles} />
              )}
              {(unsearched.length > 0 || revealedIds.length > 0) && (
                <p className="note search-coverage" role="status" tabIndex={-1} ref={coverage}>
                  {hiddenRows.length > 0 ? (
                    <>
                      タイトルが未翻訳の {hiddenRows.length} 件は、まだ検索できていません。
                      <button type="button" className="link" onClick={revealCandidates}>{hiddenRows.length > PAGE ? "次の " + PAGE + " 件を" : ""}一覧に表示して翻訳</button>
                      {failureCoverage}
                    </>
                  ) : waitingRows.length > 0 ? (
                    "候補 " + waitingRows.length + " 件はタイトルの翻訳待ちです。訳文が届くと検索結果に入ります。" + (failureCoverage ? " " + failureCoverage : "")
                  ) : failureCoverage ? (
                    failureCoverage
                  ) : (
                    "未翻訳だった候補のタイトルも検索しました。"
                  )}
                </p>
              )}
              {!attempts && !board && (
                <div className="task-list-footer"><PageSize value={pageSize} onChange={changePreferences} /></div>
              )}
              {!board && <Pager total={rows.length} shown={shown} pageSize={pageSize} onMore={() => setShown(shown + pageSize)} />}
            </Panel>
          );
        }}
      </ListTitleTranslations>
    </div>
  );
}
