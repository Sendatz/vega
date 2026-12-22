import { CardTitle } from "../components/CardLayout.jsx";
import { isBoolean, useChartPref } from "../use-chart-pref.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { BarChart3, Download, Info, Maximize2, MoreHorizontal, Table2, X } from "lucide-react";
import { useApp } from "../app-context.jsx";
import { download, stamp } from "../data.js";
import { Popover } from "../primitives.jsx";
import { csvText, downloadPng, downloadSvg } from "./export.js";
import echarts from "./echarts.js";
import { ChartViewport, HeightHandle, ViewportTools, useViewport, validHeight } from "./viewport.jsx";
import "./preferences.css";
import { useChartTheme } from "./theme.js";

function DataTable({ columns, rows, caption, pageSize = Infinity }) {
  const [requested, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = Math.min(requested, pages - 1);
  const visible = pages === 1 ? rows : rows.slice(page * pageSize, (page + 1) * pageSize);
  return (
    <>
      <div className="chart-table-wrap">
        <table className="data-table compact chart-table" aria-label={caption + "の表"}>
          <thead>
            <tr>{columns.map((c) => <th key={c.key} className={c.num ? "num" : ""}>{c.label}</th>)}</tr>
          </thead>
          <tbody>
            {visible.map((row, i) => (
              <tr key={i}>{columns.map((c) => <td key={c.key} className={c.num ? "num" : ""}>{c.format ? c.format(row[c.key], row) : (row[c.key] ?? "—")}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
      {pages > 1 && <div className="chart-tools">
        <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>前のページ</button>
        <span>{page + 1} / {pages}</span>
        <button type="button" disabled={page + 1 === pages} onClick={() => setPage(page + 1)}>次のページ</button>
      </div>}
    </>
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

function ExpandedPlot({ children }) {
  const ref = useRef(null);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    const resize = () => setHeight(element.clientHeight);
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return <div ref={ref} className="chart-body chart-expanded-body">{height > 0 && children({ height, expanded: true })}</div>;
}

export default function ChartFrame({
  id,
  title,
  badge,
  definition,
  columns = [],
  rows = [],
  controls,
  tablePageSize,
  footer,
  height = 264,
  minHeight,
  numeric = false,
  resizable = numeric,
  show = true,
  time = false,
  log = false,
  bucketCounts,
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
  const [savedHeight, setHeight] = useChartPref("height:" + id, height, validHeight);
  const [preview, setPreview] = useState(null);
  const plotHeight = Math.max(minHeight ?? 0, preview ?? savedHeight);
  const viewport = useViewport(id, log, app, bucketCounts);
  const active = numeric && app.screen === "analytics";
  const dialogRef = useRef(null);
  if (!show && !expanded) return null;
  return (
    <ChartViewport.Provider value={active ? viewport : null}>
      <section className="chart-frame" data-chart={id} ref={ref} aria-label={title}>
        <div className="chart-head">
          <CardTitle as="h3">{title}</CardTitle>
          {badge}
          <div className="chart-tools">
            {controls}
            {active && !table && !empty && <ViewportTools viewport={viewport} chart={chart} time={time} />}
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
          <DataTable columns={columns} rows={rows} caption={title} pageSize={tablePageSize} />
        ) : (
          <div className="chart-body" style={auto ? undefined : { height: plotHeight }}>{children({ height: auto ? 264 : plotHeight, expanded: false })}</div>
        )}
        {footer && !empty && <div className="chart-foot">{footer}</div>}
        {resizable && !auto && !empty && !table && app.screen === "analytics" && <HeightHandle minimum={minHeight} height={plotHeight} setHeight={setHeight} preview={setPreview} />}
        <Dialog.Root open={expanded} onOpenChange={setExpanded}>
          {expanded && (
            <Dialog.Portal>
              <Dialog.Overlay className="overlay" />
              <Dialog.Content ref={dialogRef} className="dialog chart-dialog" aria-describedby={undefined} onCloseAutoFocus={(event) => { event.preventDefault(); menuButton()?.focus({ preventScroll: true }); }}>
                <div className="chart-head">
                  <Dialog.Title>{title}</Dialog.Title>
                  <div className="chart-tools">
                    {active && !empty && !table && <ViewportTools viewport={viewport} time={time} chart={() => dialogRef.current?.querySelector("[data-echart]")?.echart} />}
                    <Dialog.Close className="icon" aria-label="閉じる"><X size={16} /></Dialog.Close>
                  </div>
                </div>
                {empty ? <p className="chart-summary">{empty}</p> : table ? <DataTable columns={columns} rows={rows} caption={title} pageSize={tablePageSize} /> : <ExpandedPlot>{children}</ExpandedPlot>}
                {footer && !empty && <div className="chart-foot chart-expanded-foot">{footer}</div>}
              </Dialog.Content>
            </Dialog.Portal>
          )}
        </Dialog.Root>
      </section>
    </ChartViewport.Provider>
  );
}
