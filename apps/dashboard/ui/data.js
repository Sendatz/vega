import { refreshSeconds } from "./live-refresh.js";
import { useEffect, useState } from "react";
import { rangeParams, useApp } from "./app-context.jsx";

const PAGE = 500;
const MAX_PAGES = 4;

export function useAllTasks(target = "tasks", { enabled = true, ids = [] } = {}) {
  const { clock, interval, range } = useApp();
  const rangeQuery = new URLSearchParams(rangeParams(range)).toString();
  const idsKey = target === "tasks" && ids.length ? [...new Set(ids)].sort().join(",") : "";
  const scope = rangeQuery + (idsKey ? "&ids=" + idsKey : "");
  const [state, setState] = useState({ items: [], total: 0, status: "loading", target });
  useEffect(() => {
    if (!enabled) return undefined;
    const controller = new AbortController();
    const force = clock.manual === clock.tick && clock.tick > 0;
    (async () => {
      setState((s) => ({ ...s, status: s.target === target && s.scope === scope && s.items.length ? "refreshing" : "loading" }));
      try {
        let cursor = null;
        let items = [];
        let total = 0;
        for (let page = 0; page < MAX_PAGES; page++) {
          const params = new URLSearchParams({ ...Object.fromEntries(new URLSearchParams(rangeQuery)), target, limit: String(PAGE), refresh: String(refreshSeconds(interval)) });
          if (cursor) params.set("cursor", cursor);
          if (force && page === 0) params.set("force", "1");
          const response = await fetch("/api/v2/tasks?" + params, { signal: controller.signal });
          if (!response.ok) throw new Error(String(response.status));
          const body = await response.json();
          items = items.concat(body.items);
          total = body.total;
          cursor = body.nextCursor;
          if (!cursor) break;
        }
        if (idsKey) {
          const missing = [...new Set(ids)].filter((id) => !items.some((row) => row.id === id));
          const older = await Promise.all(missing.map(async (id) => {
            const r = await fetch("/api/v2/tasks/" + encodeURIComponent(id), { signal: controller.signal });
            return r.ok ? await r.json() : null;
          }));
          items = items.concat(older.filter(Boolean));
        }
        if (!controller.signal.aborted)
          setState({ items, total, status: "ready", target, scope, truncated: Boolean(cursor) });
      } catch {
        if (!controller.signal.aborted) setState((s) => s.target === target && s.scope === scope
          ? { ...s, status: "error" }
          : { items: [], total: 0, status: "error", target, scope });
      }
    })();
    return () => controller.abort();
  }, [target, scope, clock.tick, enabled]);
  return state.target === target && state.scope === scope ? state : { items: [], total: 0, status: "loading", target, scope };
}

export function download(name, text, type = "text/csv;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const stamp = () => new Date().toISOString().slice(0, 10);
