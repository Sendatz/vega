import { useEffect, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { BarChart3, LayoutGrid, ListChecks, Search, Settings2 } from "lucide-react";
import { useApp } from "../app-context.jsx";
import { VegaMark } from "../Chat.jsx";
import GlobalAsk from "./GlobalAsk.jsx";
import { chapters, navigate, savedViews, screens, taskViewPatch } from "../url-state.js";

const screenIcons = { overview: LayoutGrid, analytics: BarChart3, tasks: ListChecks, settings: Settings2 };
function localItems(query, rows, japanese) {
  const needle = query.trim().toLowerCase();
  const match = (text) => !needle || text.toLowerCase().includes(needle);
  const items = [];
  for (const [key, label] of Object.entries(screens))
    if (match(label + " " + key)) items.push({ id: "screen-" + key, group: "画面", label, icon: screenIcons[key], run: () => navigate({ screen: key, task: null, pane: null }) });
  if (needle)
    for (const [key, { label }] of Object.entries(savedViews))
      if (match(label + " " + key)) items.push({ id: "view-" + key, group: "保存ビュー", label: "タスク · " + label, icon: ListChecks, run: () => navigate({ screen: "tasks", ...taskViewPatch(key), ...(key === "all" && { view: "all" }) }) });
  if (needle)
    for (const [key, label] of Object.entries(chapters))
      if (match(label + " 設定")) items.push({ id: "chapter-" + key, group: "設定", label: "設定 · " + label, icon: Settings2, run: () => navigate({ screen: "settings", chapter: key, task: null }) });
  if (needle)
    for (const row of rows) {
      if (items.filter((i) => i.group === "タスク").length >= 8) break;
      const title = (japanese && row.titleJa) || row.title;
      if (match(row.id + " " + title + " " + (row.titleJa ?? "")))
        items.push({ id: "task-" + row.id, group: "タスク", label: row.id + " · " + title, icon: Search, run: () => navigate({ task: row.id }) });
    }
  return items;
}

export default function Palette({ mode, onModeChange, overview }) {
  const app = useApp();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const rows = overview.data?.explore.rows ?? [];
  useEffect(() => {
    if (mode !== "search") setQuery("");
  }, [mode]);
  const all = useMemo(() => localItems(query, rows, app.japanese), [query, rows, app.japanese]);
  useEffect(() => setActive(0), [query]);

  function choose(item) {
    if (!item) return;
    onModeChange(null);
    item.run();
  }
  function onKeyDown(event) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown") { event.preventDefault(); setActive((a) => Math.min(all.length - 1, a + 1)); }
    else if (event.key === "ArrowUp") { event.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
    else if (event.key === "Enter") { event.preventDefault(); choose(all[active]); }
  }
  const groups = [];
  for (const item of all) {
    const last = groups.at(-1);
    if (last?.name === item.group) last.items.push(item);
    else groups.push({ name: item.group, items: [item] });
  }
  return (
    <>
      <GlobalAsk key={JSON.stringify(app.range)} mode={mode} onModeChange={onModeChange} overview={overview} />
      <Dialog.Root open={mode === "search"} onOpenChange={(open) => { if (!open) onModeChange(null); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="overlay" />
          <Dialog.Content className="dialog palette">
            <Dialog.Title className="sr-only">コマンド検索</Dialog.Title>
            <Dialog.Description className="sr-only">画面や保存ビュー、タスクを検索します。</Dialog.Description>
            <div className="palette-input">
              <Search size={17} />
              <input
                autoFocus
                role="combobox"
                aria-expanded="true"
                aria-controls="palette-list"
                aria-activedescendant={all[active] ? "palette-" + all[active].id : undefined}
                aria-label="コマンド検索"
                placeholder="画面・タスクを検索…"
                maxLength={500}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={onKeyDown}
              />
              <kbd>Esc</kbd>
            </div>
            <div className="palette-body">
              <ul id="palette-list" role="listbox" aria-label="候補">
                {groups.map((group) => (
                  <li key={group.name} role="presentation">
                    <span className="palette-group">{group.name}</span>
                    <ul role="presentation">
                      {group.items.map((item) => {
                        const index = all.indexOf(item);
                        const Icon = item.icon;
                        return (
                          <li key={item.id} id={"palette-" + item.id} role="option" aria-selected={index === active} onMouseEnter={() => setActive(index)} onClick={() => choose(item)}>
                            <Icon size={15} />{item.label}
                          </li>
                        );
                      })}
                    </ul>
                  </li>
                ))}
              </ul>
            </div>
            <footer className="palette-foot"><button type="button" className="link chat-switch" onClick={() => onModeChange("ask")}><VegaMark size={15} />Ask Vega</button><span>↑↓ 選択 · Enter 実行</span></footer>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
