import { createContext, useContext, useMemo, useSyncExternalStore } from "react";

export const SYNC_GROUP = "vega-analytics";

function hoverStore() {
  let state = { ts: null, source: null };
  const listeners = new Set();
  return {
    get: () => state,
    set(ts, source) {
      if (state.ts === ts && state.source === source) return;
      state = { ts, source };
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const idle = hoverStore();
const Context = createContext({ hover: idle, annotations: { enabled: false, events: [] } });

export const useChartSync = () => useContext(Context);

export function useHover() {
  const { hover } = useChartSync();
  return useSyncExternalStore(hover.subscribe, hover.get);
}

export function ChartSyncProvider({ children, annotations }) {
  const hover = useMemo(hoverStore, []);
  const value = useMemo(() => ({ hover, annotations }), [hover, annotations]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function snap(points, ts, key = "t") {
  if (ts == null || !points.length) return null;
  let best = null;
  for (const point of points) {
    const t = point[key];
    if (t <= ts && (best === null || t > best)) best = t;
  }
  return best;
}
