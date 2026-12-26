import { liveMode, parseRefreshChoice, refreshSeconds, startLiveRefresh } from "./live-refresh.js";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { getPref, getScoped, setPref, setScoped } from "./prefs.js";
import { getZone, setZone, tzOffsetMin } from "./format.js";
import { navigate, normalizeLocation, pageRepo, rangeParams, readRange, rangePatch, switchRepo, useLocation, zoomStack } from "./url-state.js";

const Context = createContext(null);
export const useApp = () => useContext(Context);

export const metricDefaults = {
  staleHours: 24,
  targetPerDay: 100,
  sloTarget: 99,
  sloWindowDays: 7,
  defaultStep: "auto",
  notificationsEnabled: false,
};
const refreshChoices = [0, 15, 30, 60, 300, liveMode];

function readMetrics() {
  const saved = pageRepo ? getScoped("repoMetrics", pageRepo) : getPref("metrics");
  const out = { ...metricDefaults };
  if (saved && typeof saved === "object") {
    for (const key of Object.keys(metricDefaults)) {
      const value = saved[key];
      if (typeof value === typeof metricDefaults[key] && (typeof value !== "number" || Number.isFinite(value))) out[key] = value;
    }
  }
  return out;
}

function initialInterval(legacy) {
  const seconds = parseRefreshChoice(legacy ?? getPref("refresh") ?? 60);
  return refreshChoices.includes(seconds) ? seconds : 60;
}

let legacyRefresh;
let booted = false;

function scopeRequests(repo) {
  const scoped = (url) => typeof url === "string" && url.startsWith("/api/") && !/[?&]repo=/.test(url)
    ? url + (url.includes("?") ? "&" : "?") + "repo=" + encodeURIComponent(repo)
    : url;
  const { fetch: send, EventSource: Stream } = window;
  window.fetch = (url, options) => send.call(window, scoped(url), options);
  if (Stream) window.EventSource = class extends Stream {
    constructor(url, options) { super(scoped(url), options); }
  };
}

function boot() {
  if (booted) return;
  booted = true;
  legacyRefresh = normalizeLocation();
  if (pageRepo) scopeRequests(pageRepo);
  setZone(getPref("timezone") ?? "Asia/Tokyo");
  const density = getPref("density");
  document.documentElement.dataset.density = density === "compact" ? "compact" : "standard";
}
boot();

export function AppProvider({ children }) {
  const { screen, params } = useLocation();
  const paramsKey = params.toString();
  const [japanese, setJapaneseState] = useState(() => getPref("language") !== "original");
  const [density, setDensityState] = useState(() => (getPref("density") === "compact" ? "compact" : "standard"));
  const [zone, setZoneState] = useState(getZone);
  const [theme, setThemeState] = useState(() => document.documentElement.dataset.theme ?? "system");
  const [interval, setIntervalState] = useState(() => initialInterval(legacyRefresh));
  const [metrics, setMetricsState] = useState(readMetrics);
  const [clock, setClock] = useState({ tick: 0, manual: -1 });
  const [meta, setMeta] = useState(null);
  const [registry, setRegistry] = useState(null);
  const repoId = params.get("repo") || null;
  const switching = (repoId ?? "") !== pageRepo;

  useEffect(() => void (switching && location.reload()), [switching]);
  useEffect(() => {
    fetch("/api/v2/repos").then((r) => (r.ok ? r.json() : null)).then(setRegistry).catch(() => {});
  }, []);

  const range = useMemo(() => readRange(params), [paramsKey]);
  const step = params.get("step") ?? metrics.defaultStep ?? "auto";
  const cmp = params.get("cmp") ?? "none";
  const tz = useMemo(() => tzOffsetMin(Date.now()), [zone, clock.tick]);

  useEffect(() => {
    if (!interval) return undefined;
    const advance = () => setClock((c) => ({ ...c, tick: c.tick + 1 }));
    if (interval === liveMode) return startLiveRefresh(advance);
    const timer = setInterval(advance, interval * 1000);
    return () => clearInterval(timer);
  }, [interval]);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/v2/meta", { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((value) => !controller.signal.aborted && setMeta(value))
      .catch(() => {});
    return () => controller.abort();
  }, [clock.tick]);

  const setTheme = useCallback((value) => {
    document.documentElement.dataset.theme = value;
    setPref("theme", value);
    setThemeState(value);
  }, []);
  const setJapanese = useCallback((value) => {
    setPref("language", value ? "ja" : "original");
    setJapaneseState(value);
  }, []);
  const setDensity = useCallback((value) => {
    document.documentElement.dataset.density = value;
    setPref("density", value);
    setDensityState(value);
  }, []);
  const setTimezone = useCallback((value) => {
    setZone(value);
    setPref("timezone", getZone());
    setZoneState(getZone());
  }, []);
  const setInterval_ = useCallback((value) => {
    setPref("refresh", value);
    setIntervalState(value);
  }, []);
  const setMetrics = useCallback((patch) => {
    setMetricsState((current) => {
      const next = { ...current, ...patch };
      pageRepo ? setScoped("repoMetrics", pageRepo, next) : setPref("metrics", next);
      return next;
    });
  }, []);
  const refresh = useCallback(() => setClock((c) => ({ tick: c.tick + 1, manual: c.tick + 1 })), []);

  const setRange = useCallback((next, { zoom = false } = {}) => {
    const previous = zoom ? [...zoomStack(), readRange()] : [];
    navigate(rangePatch(next), { zoom: zoom ? previous.slice(-20) : [] });
  }, []);
  const zoomBack = useCallback(() => {
    const stack = zoomStack();
    if (!stack.length) return;
    navigate(rangePatch(stack.at(-1)), { zoom: stack.slice(0, -1) });
  }, []);

  const value = {
    screen,
    params,
    range,
    step,
    cmp,
    tz,
    setRange,
    zoomBack,
    zoomDepth: zoomStack().length,
    japanese,
    setJapanese,
    density,
    setDensity,
    zone,
    setTimezone,
    theme,
    setTheme,
    interval,
    setInterval: setInterval_,
    metrics,
    setMetrics,
    clock,
    refresh,
    meta,
    refreshChoices,
    repoId,
    repos: registry?.repos,
    defaultRepoId: registry?.defaultId,
    setRepo: (id) => switchRepo(id === registry?.defaultId ? null : id),
  };
  return <Context.Provider value={value}>{switching ? null : children}</Context.Provider>;
}

const cache = new Map();

export function useApi(path, params, { enabled = true, post = false, requestParams } = {}) {
  const { clock, interval, repoId } = useApp();
  const search = new URLSearchParams(params);
  if (repoId) search.set("repo", repoId);
  const query = search.toString();
  const key = (post ? "POST " : "") + path + "?" + query;
  const [state, setState] = useState(() => cache.get(key) ?? { key: null, data: null });
  const extra = new URLSearchParams(requestParams).toString();
  const requestKey = key + "&" + extra;
  const consumed = useRef("");
  const lastForcedTick = useRef(null);
  const [request, setRequest] = useState({ key: requestKey, status: "loading" });
  const setStatus = (status, answered = false) => setRequest({ key: requestKey, status, answered });
  const status = request.key === requestKey ? request.status : "loading";
  useEffect(() => {
    if (!enabled) {
      setStatus("idle");
      return undefined;
    }
    const controller = new AbortController();
    const force = clock.manual === clock.tick && clock.tick > 0 &&
      (!requestParams || lastForcedTick.current !== clock.tick);
    if (force) lastForcedTick.current = clock.tick;
    const sending = extra !== "" && consumed.current !== extra;
    consumed.current = extra;
    const url =
      path +
      "?" +
      query + (sending ? "&" + extra : "") +
      (path.startsWith("/api/") && !query.includes("refresh=") ? "&refresh=" + refreshSeconds(interval) : "") +
      (force ? "&force=1" : "");
    setStatus(state.key === key ? "refreshing" : "loading");
    fetch(url, {
      signal: controller.signal,
      ...(post
        ? { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }
        : {}),
    })
      .then((response) => {
        if (!response.ok) throw new Error(String(response.status));
        return response.json();
      })
      .then((data) => {
        if (controller.signal.aborted) return;
        const next = { key, data };
        cache.set(key, next);
        if (cache.size > 200) cache.delete(cache.keys().next().value);
        setState(next);
        setStatus("ready", sending);
      })
      .catch((error) => {
        if (!controller.signal.aborted) setStatus(error.message === "404" ? "missing" : "error");
      });
    return () => controller.abort();
  }, [requestKey, clock.tick, enabled]);
  return {
    data: enabled ? state.data : null,
    fresh: state.key === key,
    current: enabled && state.key === key ? state.data : null,
    status,
    loading: status === "loading" || status === "refreshing",
    answered: request.key === requestKey && request.answered === true,
  };
}

export { rangeParams };
