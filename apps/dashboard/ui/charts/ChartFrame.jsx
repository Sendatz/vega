import { isBoolean, useChartPref } from "../use-chart-pref.js";
import { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { BarChart3, Download, Info, Maximize2, MoreHorizontal, Table2, X } from "lucide-react";
import { useApp } from "../app-context.jsx";
import { download, stamp } from "../data.js";
import { Popover } from "../primitives.jsx";
import { csvText, downloadPng, downloadSvg } from "./export.js";
import echarts from "./echarts.js";
import { useChartTheme } from "./theme.js";

function DataTable({ columns, rows, caption }) {
  return (
    <div className="chart-table-wrap">
      <table className="data-table compact chart-table" aria-label={caption + "の表"}>
        <thead>
          <tr>{columns.map((c) => <th key={c.key} className={c.num ? "num" : ""}>{c.label}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>{columns.map((c) => <td key={c.key} className={c.num ? "num" : ""}>{c.format ? c.format(row[c.key], row) : (row[c.key] ?? "—")}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Definition({ title, definition, meta, onClose }) {
  const panel = useRef(null);
  useEffect(() => {
    panel.current?.focus({ preventScroll: true });
    const key = (event) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
      }
    };
    const pointer = (event) => {
      if (!panel.current?.contains(event.target)) onClose(false);
    };
    document.addEventListener("keydown", key);
    document.addEventListener("pointerdown", pointer);
    return () => {
      document.removeEventListener("keydown", key);
      document.removeEventListener("pointerdown", pointer);
    };
  }, []);
  return (
    <div className="popover-panel definition-panel" role="dialog" aria-label={title + " の定義"} tabIndex={-1} ref={panel}>
      <div className="definition">
        <b>{meta?.label ?? definition?.label ?? title}</b>
        <p>{definition?.text ?? meta?.description ?? "定義は準備中です。"}</p>
        {definition?.formula && <p className="secondary">{definition.formula}</p>}
        {meta && <p className="secondary">単位: {meta.unit} · {meta.goodDirection === "up" ? "高いほど良い" : meta.goodDirection === "down" ? "低いほど良い" : "良し悪しなし"}</p>}
      </div>
      <button type="button" className="ghost definition-close" aria-label="定義を閉じる" onClick={() => onClose()}><X size={16} aria-hidden="true" /></button>
    </div>
  );
}

export default function ChartFrame({
  id,
  title,
  badge,
  definition,
  columns = [],
  rows = [],
  controls,
  footer,
  height = 264,
  children,
  empty,
}) {
  const app = useApp();
  const ref = useRef(null);
  const [table, setTable] = useChartPref("table:" + id, false, isBoolean);
  const [expanded, setExpanded] = useState(false);
  const [defined, setDefined] = useState(false);
  const meta = app.meta?.metrics?.find((m) => m.id === definition?.metric);
  const file = () => "vega-" + id + "-" + stamp();
  const theme = useChartTheme();
  const chart = () => {
    const el = ref.current?.querySelector(".chart-body [data-echart]");
    return el ? echarts.getInstanceByDom(el) : null;
  };
  const menuButton = () => ref.current?.querySelector(".chart-menu > button");
  const closeDefinition = (restore = true) => {
    setDefined(false);
    if (restore) menuButton()?.focus();
  };
  const items = [
    ["definition", Info, "指標の定義", () => setDefined(true)],
    ["table", table ? BarChart3 : Table2, table ? "グラフで表示" : "表で表示", () => setTable(!table)],
    ["expand", Maximize2, "拡大して表示", () => setExpanded(true)],
    null,
    ["csv", Download, "CSV を保存", () => download(file() + ".csv", csvText(columns, rows))],
    ["svg", Download, "SVG を保存", () => chart() && downloadSvg(chart(), file(), theme.surface)],
    ["png", Download, "PNG を保存（2x）", () => chart() && downloadPng(chart(), file(), theme.surface)],
  ];
  const auto = height === "auto";
  return (
    <section className="chart-frame" data-chart={id} ref={ref} aria-label={title}>
      <div className="chart-head">
        <h3>{title}</h3>
        {badge}
        <div className="chart-tools">
          {controls}
          <Popover
            label={title + " のメニュー"}
            menu
            className="chart-menu"
            triggerClass="ghost"
            triggerProps={{ "aria-label": title + " のメニュー", title: "メニュー" }}
            trigger={<MoreHorizontal size={18} aria-hidden="true" />}
          >
            {(close) => (
              <div className="menu-list">
                {items.map((item, i) => {
                  if (!item) return <hr key={i} role="separator" />;
                  const [key, Icon, label, run] = item;
                  return (
                    <button type="button" key={key} role="menuitem" tabIndex={-1} onClick={() => { close(); run(); }}>
                      <Icon size={15} aria-hidden="true" />{label}
                    </button>
                  );
                })}
              </div>
            )}
          </Popover>
        </div>
      </div>
      {defined && <Definition title={title} definition={definition} meta={meta} onClose={closeDefinition} />}
      {empty ? (
        <p className="chart-summary">{empty}</p>
      ) : table ? (
        <DataTable columns={columns} rows={rows} caption={title} />
      ) : (
        <div className="chart-body" style={auto ? undefined : { height }}>{children({ height: auto ? 264 : height, expanded: false })}</div>
      )}
      {footer && !empty && <div className="chart-foot">{footer}</div>}
      <Dialog.Root open={expanded} onOpenChange={setExpanded}>
        {expanded && (
          <Dialog.Portal>
            <Dialog.Overlay className="overlay" />
            <Dialog.Content className="dialog chart-dialog" aria-describedby={undefined}>
              <div className="chart-head">
                <Dialog.Title>{title}</Dialog.Title>
                <Dialog.Close className="icon end" aria-label="閉じる"><X size={16} /></Dialog.Close>
              </div>
              <div className="chart-body" style={{ height: "min(70vh, 560px)" }}>
                {children({ height: 520, expanded: true })}
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        )}
      </Dialog.Root>
    </section>
  );
}
