import { BookMarked, Settings as Cog, SlidersHorizontal } from "lucide-react";
import { VegaMark } from "../Chat.jsx";

import { useApp } from "../app-context.jsx";
import { Popover, Segmented } from "../primitives.jsx";
import { carried, hrefFor, mainScreens, screenHref, screens } from "../url-state.js";

const themes = [
  ["system", "システム"],
  ["light", "ライト"],
  ["dark", "ダーク"],
];

export function DisplayMenu() {
  const app = useApp();
  return (
    <Popover
      label="表示の設定"
      triggerClass="ghost"
      triggerProps={{ "aria-label": "表示", title: "表示" }}
      trigger={<SlidersHorizontal size={18} aria-hidden="true" />}
    >
      {(close) => (
        <div className="menu-form">
          <div className="field">
            <span className="field-label">テーマ</span>
            <Segmented label="テーマ" value={app.theme} options={themes} onChange={app.setTheme} />
          </div>
          <div className="field">
            <span className="field-label">言語</span>
            <Segmented
              label="言語"
              value={app.japanese ? "ja" : "original"}
              options={[["ja", "日本語"], ["original", "原文"]]}
              onChange={(value) => app.setJapanese(value === "ja")}
            />
          </div>
          <div className="field">
            <span className="field-label">表の密度</span>
            <Segmented
              label="表の密度"
              value={app.density}
              options={[["standard", "標準"], ["compact", "コンパクト"]]}
              onChange={app.setDensity}
            />
          </div>
          <a className="menu-link" onClick={close} href={hrefFor({ screen: "settings", chapter: "display" }, { screen: "settings", params: carried(app.params) })}>
            すべての設定を開く
          </a>
        </div>
      )}
    </Popover>
  );
}

function RepoSwitcher() {
  const { repoId, repos, defaultRepoId, setRepo } = useApp();
  const value = repoId ?? defaultRepoId;
  return (
    <select aria-label="リポジトリ" value={value} onChange={(event) => setRepo(event.target.value)} style={{ minWidth: 0, maxWidth: 240 }}>
      {!repos.some(({ id }) => id === value) && <option value={value} disabled>不明なリポジトリ</option>}
      {repos.map(({ id, repo, root }) => <option key={id} value={id}>{repos.filter((other) => other.repo === repo).length > 1 ? repo + " · " + root : repo}</option>)}
    </select>
  );
}

export default function TopBar({ repo, onPalette }) {
  const app = useApp();
  return (
    <header className="top-bar">
      <a href={screenHref("overview", {}, app.params)} className="brand" aria-label="Vega 概要">
        <svg width="26" height="26" viewBox="0 0 32 32" fill="currentColor" aria-hidden="true">
          <path d="M16 0C18 11 21 14 32 16C21 18 18 21 16 32C14 21 11 18 0 16C11 14 14 11 16 0Z" />
          <path d="M26 0Q26.8 5.2 32 6Q26.8 6.8 26 12Q25.2 6.8 20 6Q25.2 5.2 26 0Z" opacity=".65" />
        </svg>
        <span className="brand-name">Vega</span>
      </a>
      {app.repos?.length > 1 ? <RepoSwitcher /> : <span className="repo-badge" title={repo}>
        <BookMarked size={14} aria-hidden="true" />
        <span>{repo ?? "…"}</span>
      </span>}
      <nav aria-label="メインナビゲーション" className="primary-tabs">
        {mainScreens.map((key) => (
          <a
            key={key}
            href={screenHref(key, {}, app.params)}
            aria-current={app.screen === key ? "page" : undefined}
          >
            {screens[key]}
          </a>
        ))}
      </nav>
      <div className="bar-utilities">
        <button type="button" className="bar-button ask-vega" onClick={onPalette} aria-label="Ask Vega" title="Ask Vega">
          <VegaMark size={16} />
          <span aria-hidden="true">Ask Vega</span>
        </button>
        <DisplayMenu />
        <a
          className="ghost settings-link"
          href={hrefFor({ screen: "settings" }, { params: carried(app.params) })}
          aria-label="設定"
          aria-current={app.screen === "settings" ? "page" : undefined}
          title="設定 (⌘,)"
        >
          <Cog size={18} aria-hidden="true" />
        </a>
      </div>
    </header>
  );
}
