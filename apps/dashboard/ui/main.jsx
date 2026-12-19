import "./tokens.css";
import "./time.css";
import "./pr.css";
import "./app.css";
import "./foundation.css";
import { useEffect, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, useApi, useApp, rangeParams } from "./app-context.jsx";
import { Intelligence } from "./Intelligence.jsx";
import Inspector from "./inspector/Inspector.jsx";
import Palette from "./palette/Palette.jsx";
import Analytics from "./screens/Analytics.jsx";
import Overview from "./screens/Overview.jsx";
import Tasks from "./screens/Tasks.jsx";
import Settings from "./settings/Settings.jsx";
import ContextBar from "./shell/ContextBar.jsx";
import TopBar from "./shell/TopBar.jsx";
import { navigate, screens } from "./url-state.js";

function useShortcuts(openPalette) {
  useEffect(() => {
    function keys(event) {
      const typing = event.target.closest?.("input,textarea,select,[contenteditable=true]");
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        openPalette();
      } else if ((event.metaKey || event.ctrlKey) && event.key === ",") {
        event.preventDefault();
        navigate({ screen: "settings", task: null });
      } else if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey && !typing) {
        event.preventDefault();
        openPalette();
      } else if (event.key === "Escape" && !event.defaultPrevented && !typing && !document.querySelector("[role=dialog]:not(.inspector-dialog)")) {
        if (new URLSearchParams(location.hash.split("?")[1]).has("task")) navigate({ task: null, pane: null }, { replace: true });
      }
    }
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [openPalette]);
}

function useChromeOffset() {
  useLayoutEffect(() => {
    const measure = () => {
      const context = document.querySelector(".context-bar");
      const bar = document.querySelector(".top-bar")?.getBoundingClientRect().height ?? 0;
      const sticky = context && getComputedStyle(context).position === "sticky" ? context.getBoundingClientRect().height : 0;
      document.documentElement.style.setProperty("--top-bar-h", bar + "px");
      document.documentElement.style.setProperty("--chrome-offset", bar + sticky + "px");
    };
    const observer = new ResizeObserver(measure);
    const watch = () => {
      observer.disconnect();
      for (const node of document.querySelectorAll(".top-bar, .context-bar")) observer.observe(node);
      measure();
    };
    watch();
    const mutations = new MutationObserver(watch);
    mutations.observe(document.getElementById("root"), { childList: true });
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      mutations.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
}

function useChatViewport() {
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const style = document.documentElement.style;
    function resize() {
      if (viewport.scale !== 1) return;
      style.setProperty("--chat-viewport-top", viewport.offsetTop + "px");
      style.setProperty("--chat-viewport-height", viewport.height + "px");
    }
    resize();
    viewport.addEventListener("resize", resize);
    viewport.addEventListener("scroll", resize);
    window.addEventListener("scroll", resize);
    return () => {
      viewport.removeEventListener("resize", resize);
      viewport.removeEventListener("scroll", resize);
      window.removeEventListener("scroll", resize);
    };
  }, []);
}

function skipToMain(event) {
  event.preventDefault();
  const main = document.getElementById("main");
  main?.focus();
  main?.scrollIntoView({ block: "start" });
}

function Shell() {
  const app = useApp();
  const [palette, setPalette] = useState(null);
  useShortcuts(() => setPalette("search"));
  useChromeOffset();
  useChatViewport();
  useEffect(() => {
    document.title = screens[app.screen] + " · Vega";
  }, [app.screen]);
  const overview = useApi("/api/overview", rangeParams(app.range));
  const taskId = app.params.get("task");
  const main = app.screen !== "settings";
  const Screen = { overview: Overview, analytics: Analytics, tasks: Tasks, settings: Settings }[app.screen];
  const dock = main && taskId;
  return (
    <>
      <a className="skip-link" href="#main" onClick={skipToMain}>メインコンテンツへスキップ</a>
      <TopBar repo={app.meta?.repo ?? overview.data?.repo} onPalette={() => setPalette("ask")} />
      {main && <ContextBar overview={overview} />}
      <div className={"workspace" + (dock ? " with-inspector" : "")}>
        <main id="main" tabIndex={-1} aria-busy={overview.loading}>
          {overview.status === "error" && !overview.data && (
            <div role="alert" className="banner bad">データを取得できませんでした。<button type="button" onClick={app.refresh}>再試行</button></div>
          )}
          <Screen overview={overview} />
        </main>
        {dock && <Inspector key={taskId} taskId={taskId} repo={overview.data?.repo ?? app.meta?.repo ?? ""} />}
      </div>
      <Palette mode={palette} onModeChange={setPalette} overview={overview} />
    </>
  );
}

createRoot(document.getElementById("root")).render(
  <Intelligence>
    <AppProvider>
      <Shell />
    </AppProvider>
  </Intelligence>,
);
