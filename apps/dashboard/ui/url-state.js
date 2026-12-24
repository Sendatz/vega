import { stageOrder, taskStageNames } from "./format.js";
import { useSyncExternalStore } from "react";
import { resolveRange } from "../time-range.mjs";
import { getScoped, setScoped } from "./prefs.js";

export const screens = {
  overview: "概要",
  analytics: "分析",
  tasks: "タスク",
  settings: "設定",
};
export const mainScreens = ["overview", "analytics", "tasks"];
export const steps = [
  ["auto", "自動"],
  ["1m", "1分"],
  ["5m", "5分"],
  ["15m", "15分"],
  ["30m", "30分"],
  ["1h", "1時間"],
  ["3h", "3時間"],
  ["6h", "6時間"],
  ["12h", "12時間"],
  ["1d", "1日"],
  ["1w", "1週"],
];
export const compares = [
  ["none", "なし"],
  ["previous", "前期間"],
  ["P7D", "1週間前"],
];
export const facetKeys = ["stage", "ci", "model", "kind", "owner", "gate"];
export const primaryScopes = ["all", "open", "merged", "stopped"];
export const attentionViews = {
  stale: { label: "滞留", stale: true },
  firstFail: { label: "初回不合格", filters: { failed: "true" } },
  ciFail: { label: "CI 失敗", filters: { ci: "failure" } },
};
export const statusViews = {
  all: { label: "すべて" },
  open: { label: "未完了", filters: { active: "true" } },
  ...Object.fromEntries([...stageOrder, "merged", "stopped"].map((stage) => [
    stage, { label: taskStageNames[stage], filters: { stage } },
  ])),
};
export const savedViews = { ...statusViews, ...attentionViews };

export function taskViewPatch(key, params = snapshot().params) {
  const { attention, view } = readFilters(params);
  if (Object.hasOwn(attentionViews, key)) {
    return {
      target: null, passed: null, first: null, task: null,
      view: key === "stale" ? "open" : view === "all" ? null : view,
      attention: key,
      ids: null,
      ...(key === "stale" && { "f.stage": null }),
    };
  }
  return {
    target: null, passed: null, first: null, task: null,
    view: key === "all" ? null : key,
    "f.stage": null,
    attention: attention === "stale" ? null : attention,
    ids: null,
  };
}
export const chapters = {
  display: "表示",
  metrics: "指標と目標",
  ai: "AI",
  connections: "接続",
  privacy: "データとプライバシー",
};
export const sections = {
  flow: "フロー",
  quality: "品質",
  ci: "CI と SLO",
  compare: "比較",
  economics: "経済性・介入",
  evolution: "防御層と進化",
  repos: "リポジトリ比較",
};

const redirectViews = {
  stale: "stale",
  rework: "firstFail",
  active: "open",
  failure: "ciFail",
};

function legacyHash(hash, search) {
  const [path, query = ""] = hash.replace(/^#\/?/, "").split("?");
  const [name, key] = path.split("/");
  const carry = new URLSearchParams(query);
  const out = new URLSearchParams();
  for (const [k, v] of carry) if (!["trend"].includes(k)) out.set(k, v);
  for (const k of ["minutes", "days", "from", "to"]) {
    if (search.has(k) && !out.has(k)) {
      if (k === "minutes") out.set("last", search.get(k));
      else if (k === "days") out.set("last", String(Number(search.get(k)) * 1440));
      else out.set(k, search.get(k));
    }
  }
  const go = (screen, extra = {}) => {
    for (const [k, v] of Object.entries(extra)) out.set(k, v);
    return "#/" + screen + (out.size ? "?" + out : "");
  };
  if (search.get("trend") === "statuses") return go("analytics", { section: "flow" });
  switch (name) {
    case "active":
      return go("tasks", { view: redirectViews[key] ?? "open" });
    case "health":
      return go("analytics", { section: "ci" });
    case "quality":
      return key === "failed"
        ? go("tasks", { target: "attempts", passed: "false" })
        : go("analytics", { section: "quality" });
    case "tasks":
      if (key === "failure") return go("tasks", { view: "ciFail" });
      if (key === "success" || key === "pending") return go("tasks", { "f.ci": key });
      if (key === "failures") return go("tasks", { failed: "true" });
      if (["merged", "cycle", "prMinutes"].includes(key)) return go("tasks", { view: "merged" });
      return go("tasks");
    case "overview":
    case "":
      return go("overview");
    default:
      return null;
  }
}

let initialLocation = true;
export let pageRepo;

export function rememberRange(range) {
  setScoped("sharedDisplay", "range", range);
}

export function selectSharedOption(key, value, options) {
  if (!options.some(([option]) => option === value)) return;
  setScoped("sharedDisplay", key, value);
  navigate({ [key]: value });
}

function restoredSearch() {
  const params = new URLSearchParams();
  const range = getScoped("sharedDisplay", "range");
  if (range && typeof range === "object") {
    const saved = "minutes" in range ? { minutes: range.minutes } : { from: range.from, to: range.to };
    try {
      resolveRange(saved, Date.now());
      if (!("minutes" in saved) || Number.isSafeInteger(saved.minutes)) {
        for (const [key, value] of Object.entries(rangePatch(saved))) {
          if (value !== null) params.set(key, value);
        }
      }
    } catch {
      // An invalid saved period falls back to the normal URL default.
    }
  }
  for (const [key, options] of [["step", steps], ["cmp", compares]]) {
    const saved = getScoped("sharedDisplay", key);
    if (options.some(([value]) => saved === value)) params.set(key, saved);
  }
  return params.size ? "?" + params : "";
}

export function normalizeLocation() {
  const search = new URLSearchParams(location.search);
  let hash = location.hash;
  const restore = initialLocation && !history.state?.zoom?.length &&
    (!hash || /^#\/(overview|analytics|tasks)$/.test(hash)) &&
    [...search.keys()].every((key) => key === "refresh");
  initialLocation = false;
  if (!/^#\/(overview|analytics|tasks|settings)(\?|$)/.test(hash)) {
    hash = legacyHash(hash, search) ?? "#/overview";
  } else if (["minutes", "days", "from", "to"].some((k) => search.has(k))) {
    const [path, query = ""] = hash.slice(1).split("?");
    const params = new URLSearchParams(query);
    if (!params.has("last") && !params.has("from")) {
      if (search.has("minutes")) params.set("last", search.get("minutes"));
      else if (search.has("days")) params.set("last", String(Number(search.get("days")) * 1440));
      else if (search.has("from") && search.has("to")) {
        params.set("from", search.get("from"));
        params.set("to", search.get("to"));
      }
    }
    hash = "#" + path + (params.size ? "?" + params : "");
  }
  if (restore) hash += restoredSearch();
  if (hash !== location.hash || search.size)
    history.replaceState(history.state, "", location.pathname + hash);
  pageRepo ??= parse().params.get("repo") ?? "";
  return search.get("refresh");
}

function parse() {
  const [path, query = ""] = location.hash.replace(/^#\/?/, "").split("?");
  const screen = Object.hasOwn(screens, path) ? path : "overview";
  return { screen, params: new URLSearchParams(query) };
}

let cache = { key: null, value: null };
function snapshot() {
  const key = location.hash;
  if (cache.key !== key) cache = { key, value: parse() };
  return cache.value;
}
function subscribe(callback) {
  const changed = () => {
    normalizeLocation();
    if (pageRepo && history.state === null && !snapshot().params.has("repo"))
      history.replaceState(null, "", location.pathname + hrefFor({ repo: pageRepo }));
    callback();
  };
  window.addEventListener("popstate", changed);
  window.addEventListener("hashchange", changed);
  window.addEventListener("vega:navigate", callback);
  return () => {
    window.removeEventListener("popstate", changed);
    window.removeEventListener("hashchange", changed);
    window.removeEventListener("vega:navigate", callback);
  };
}

export function useLocation() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function currentState() {
  return snapshot();
}

export const carriedKeys = ["last", "from", "to", "step", "cmp", "repo"];

export function carried(params = snapshot().params, keys = carriedKeys) {
  const out = new URLSearchParams();
  for (const key of keys) if (params.has(key)) out.set(key, params.get(key));
  return out;
}

export function switchRepo(repo) {
  history.replaceState({ ...history.state }, "", location.href);
  navigate({ repo, task: null }, { zoom: [] });
}

export function screenHref(screen, patch = {}, params = snapshot().params) {
  return hrefFor({ screen, ...patch }, { screen, params: carried(params, screen === "settings" ? ["repo"] : carriedKeys) });
}

export function hrefFor(patch, base = snapshot()) {
  const params = new URLSearchParams(base.params);
  let screen = base.screen;
  for (const [k, v] of Object.entries(patch)) {
    if (k === "screen") screen = v;
    else if (v === null || v === undefined || v === "") params.delete(k);
    else params.set(k, String(v));
  }
  return "#/" + screen + (params.size ? "?" + params : "");
}

export function navigate(patch, { replace = false, reset = false, zoom } = {}) {
  const base = reset ? { screen: snapshot().screen, params: new URLSearchParams() } : snapshot();
  const next = hrefFor(patch, base);
  if (next === location.hash) return;
  const state = zoom === undefined ? null : { zoom };
  history[replace ? "replaceState" : "pushState"](state, "", location.pathname + next);
  window.dispatchEvent(new Event("vega:navigate"));
  const displayOnly = !reset && Object.keys(patch).every((key) => carriedKeys.includes(key));
  if (!replace && !displayOnly && !("task" in patch && Object.keys(patch).length <= 2)) window.scrollTo?.(0, 0);
}

export function zoomStack() {
  return Array.isArray(history.state?.zoom) ? history.state.zoom : [];
}

export function readRange(params = snapshot().params) {
  if (params.has("from") && params.has("to")) {
    const from = Number(params.get("from"));
    const to = Number(params.get("to"));
    if (Number.isSafeInteger(from) && Number.isSafeInteger(to) && from < to) return { from, to };
  }
  const last = Number(params.get("last"));
  return { minutes: Number.isSafeInteger(last) && last > 0 ? last : 1440 };
}

export function rangeParams(range) {
  return "minutes" in range
    ? { minutes: String(range.minutes) }
    : { from: String(range.from), to: String(range.to) };
}

export function rangePatch(range) {
  return "minutes" in range
    ? { last: range.minutes === 1440 ? null : range.minutes, from: null, to: null }
    : { last: null, from: range.from, to: range.to };
}

export function readFilters(params = snapshot().params) {
  const facets = {};
  for (const key of facetKeys) {
    const value = params.get("f." + key);
    if (value) facets[key] = value.split(",").filter(Boolean);
  }
  const saved = params.get("view");
  const requestedAttention = params.get("attention") ?? saved;
  const stage = facets.stage?.length === 1 && facets.stage[0];
  const view = facets.stage?.length
    ? Object.hasOwn(statusViews, stage) ? stage : "all"
    : Object.hasOwn(statusViews, saved) ? saved : saved === "stale" ? "open" : "all";
  const attention = Object.hasOwn(attentionViews, requestedAttention) &&
    (requestedAttention !== "stale" || (!facets.stage?.length && view === "open"))
    ? requestedAttention : null;
  return {
    attention,
    target: params.get("target") === "attempts" ? "attempts" : "tasks",
    view,
    q: params.get("q") ?? "",
    ids: (params.get("ids") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    facets,
    failed: params.get("failed") === "true",
    passed: params.get("passed") ?? "",
    first: params.get("first") === "true",
  };
}
