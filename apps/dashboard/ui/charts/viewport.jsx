import { createContext, useContext, useEffect, useRef, useState } from "react";
import { RotateCcw, ZoomIn } from "lucide-react";
import { Popover } from "../primitives.jsx";
import { isBoolean, useChartPref } from "../use-chart-pref.js";
import { fitRange, validRange, zoomRange } from "./viewport-range.js";

export const ChartViewport = createContext(null);
export const useChartViewport = () => useContext(ChartViewport);

export function useViewport(id, log, app, bucketCounts) {
  const [manual, setManual] = useState(null);
  const [rectangle, setRectangle] = useState(false);
  const [pinch, setPinch] = useState(false);
  const [fit, setFit] = useChartPref("fit:" + id, false, isBoolean);
  const [period, setPeriod] = useState(null);
  const ownsPeriod = period?.depth === app.zoomDepth && period.from === app.range.from && period.to === app.range.to;
  const step = bucketCounts?.step;
  let y = validRange(manual?.range, log) ? manual.range : null;
  if (y && step && manual.step !== step && bucketCounts.positive.length) {
    if (!bucketCounts.positive.some((value) => value >= y[0] && value <= y[1])) {
      y = fitRange(bucketCounts.positive, log);
    }
    setManual(y ? { range: y, step } : null);
  }
  return {
    y, fit, setFit: (next) => { setManual(null); setFit(next); }, rectangle, setRectangle, pinch, setPinch, ownsPeriod,
    setY: (next) => { if (validRange(next, log)) setManual({ range: next, step }); },
    selectPeriod: (next) => {
      setPeriod({ ...next, depth: app.zoomDepth + 1 });
      app.setRange(next, { zoom: true });
    },
    reset: () => {
      setManual(null);
      if (ownsPeriod) app.zoomBack();
      setPeriod(null);
    },
  };
}

export function viewportOption(option, viewport, values, unit = "") {
  if (!viewport || !values) return option;
  const axis = option.yAxis;
  const range = viewport.y ?? (viewport.fit ? fitRange(values, axis.type === "log") : null);
  if (!range) return option;
  const yAxis = { ...axis, min: range[0], max: range[1], splitNumber: 5 };
  delete yAxis.interval;
  if (axis.type === "log") {
    const [min, max] = range.map(Math.log);
    const ticks = Array.from({ length: 5 }, (_, i) => Math.exp(min + (max - min) * i / 4));
    yAxis.axisLabel = { ...axis.axisLabel, customValues: ticks };
  }
  const format = axis.axisLabel?.formatter;
  const samples = Array.from({ length: 6 }, (_, i) => range[0] + (range[1] - range[0]) * i / 5);
  if (!format || new Set(samples.map((value) => format(value))).size < samples.length) {
    const digits = Math.max(0, Math.min(20, 1 - Math.floor(Math.log10((range[1] - range[0]) / 5))));
    const labels = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: digits });
    yAxis.axisLabel = { ...yAxis.axisLabel, formatter: (value) => labels.format(value) + unit };
  }
  return { ...option, yAxis };
}

function bounds(chart) {
  const grid = chart.getModel()?.getComponent("grid", 0)?.coordinateSystem?.getRect();
  if (!grid) return null;
  const axis = chart.getModel().getComponent("yAxis", 0)?.axis;
  const range = axis?.scale.getExtent();
  const log = axis?.scale.type === "log";
  return validRange(range, log) ? { grid, range, log } : null;
}

export function ViewportTools({ viewport, chart, time }) {
  const adjust = (factor) => {
    const current = chart();
    const scale = current && bounds(current);
    if (scale) viewport.setY(zoomRange(scale.range, factor, 0.5, scale.log));
  };
  const zoomed = Boolean(viewport.y || viewport.ownsPeriod);
  const active = zoomed || viewport.fit || viewport.rectangle || viewport.pinch;
  const tools = useRef(null);
  const reset = () => {
    viewport.reset();
    tools.current?.querySelector(".chart-zoom-trigger")?.focus({ preventScroll: true });
  };
  return (
    <div className="chart-viewport-tools" ref={tools} role="group" aria-label="グラフの表示範囲">
      <button type="button" className="ghost chart-zoom-reset" aria-label="ズーム解除" title="ズーム解除" disabled={!zoomed} onClick={reset}>
        <RotateCcw size={16} aria-hidden="true" />
      </button>
      <Popover className="chart-zoom-popover" panelClass="chart-zoom-panel" triggerClass={"ghost chart-zoom-trigger" + (active ? " chart-zoom-active" : "")}
        label="ズーム設定"
        triggerProps={{ "aria-label": "ズーム", title: "ズーム" }}
        trigger={<ZoomIn size={17} aria-hidden="true" />}>
        <div className="chart-zoom-options">
          <div className="chart-y-buttons" role="group" aria-label="Y軸">
            <button type="button" className="ghost" aria-label="Y軸を拡大" onClick={() => adjust(0.7)}>Y＋</button>
            <button type="button" className="ghost" aria-label="Y軸を縮小" onClick={() => adjust(1 / 0.7)}>Y−</button>
          </div>
          <label><input type="checkbox" checked={viewport.fit} onChange={(e) => viewport.setFit(e.target.checked)} /> Y軸を自動調整</label>
          {time && <button type="button" className="ghost chart-rectangle" aria-pressed={viewport.rectangle} onClick={() => viewport.setRectangle(!viewport.rectangle)} title="グラフ上をドラッグして時間とY軸を拡大">範囲指定 XY</button>}
          <button type="button" className="ghost chart-pinch" aria-pressed={viewport.pinch} onClick={() => viewport.setPinch(!viewport.pinch)} title="グラフ上で二本指を広げるか縮める">ピンチ拡大</button>
        </div>
      </Popover>

    </div>
  );
}

export function AxisGestures({ chart, viewport, layout }) {
  const handle = useRef(null);
  const drag = useRef(null);
  const current = useRef(null);
  current.current = viewport;
  const scale = layout;
  useEffect(() => {
    const element = handle.current;
    if (!element || !scale) return;
    const wheel = (event) => {
      const now = bounds(chart);
      if (!now) return;
      event.preventDefault();
      const anchor = 1 - (event.clientY - element.getBoundingClientRect().top) / now.grid.height;
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 160 : 1);
      current.current.setY(zoomRange(now.range, Math.exp(Math.max(-1, Math.min(1, delta * 0.003))), anchor, now.log));
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [chart, Boolean(scale)]);
  useEffect(() => {
    if (!viewport.pinch) return;
    const element = chart.getDom();
    let pinch;
    const distance = (touches) => Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
    const start = (event) => {
      if (event.touches.length !== 2) return;
      const initial = bounds(chart);
      if (!initial) return;
      const center = (event.touches[0].clientY + event.touches[1].clientY) / 2 - element.getBoundingClientRect().top;
      pinch = { ...initial, distance: distance(event.touches), anchor: 1 - (center - initial.grid.y) / initial.grid.height };
    };
    const move = (event) => {
      if (!pinch || event.touches.length !== 2) return;
      if (event.cancelable) event.preventDefault();
      current.current.setY(zoomRange(pinch.range, pinch.distance / distance(event.touches), pinch.anchor, pinch.log));
    };
    const end = () => { pinch = null; };
    element.addEventListener("touchstart", start);
    element.addEventListener("touchmove", move, { passive: false });
    element.addEventListener("touchend", end);
    element.addEventListener("touchcancel", end);
    return () => {
      element.removeEventListener("touchstart", start);
      element.removeEventListener("touchmove", move);
      element.removeEventListener("touchend", end);
      element.removeEventListener("touchcancel", end);
    };
  }, [chart, viewport.pinch]);
  if (!scale) return null;
  const { grid, right } = scale;
  return (
    <div ref={handle} className="chart-y-gesture" aria-hidden="true" title="ドラッグまたはホイールでY軸を調整"
      style={{ top: grid.y, height: grid.height, left: right ? grid.x + grid.width : Math.max(0, grid.x - 64), width: right ? scale.width - grid.x - grid.width : Math.min(64, grid.x) }}
      onPointerDown={(event) => {
        if (event.pointerType === "touch" || event.button !== 0) return;
        const initial = bounds(chart);
        if (!initial) return;
        drag.current = { ...initial, id: event.pointerId, start: event.clientY, anchor: 1 - (event.clientY - event.currentTarget.getBoundingClientRect().top) / initial.grid.height };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const gesture = drag.current;
        if (gesture?.id !== event.pointerId) return;
        viewport.setY(zoomRange(gesture.range, Math.exp((event.clientY - gesture.start) * 0.012), gesture.anchor, gesture.log));
      }}
      onLostPointerCapture={() => { drag.current = null; }}
    />
  );
}

const minHeight = 160;
const maxHeight = 900;
const clampHeight = (value) => Math.max(minHeight, Math.min(maxHeight, Math.round(value)));
export const validHeight = (value) => Number.isInteger(value) && value >= minHeight && value <= maxHeight;

export function HeightHandle({ height, setHeight, preview, minimum = minHeight }) {
  const drag = useRef(null);
  return (
    <div className="chart-height-handle" role="separator" tabIndex={0} aria-label="グラフの高さ" aria-orientation="horizontal"
      aria-valuemin={minimum} aria-valuemax={maxHeight} aria-valuenow={height}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, start: event.clientY, height, next: height };
      }}
      onPointerMove={(event) => {
        const gesture = drag.current;
        if (gesture?.id !== event.pointerId) return;
        gesture.next = Math.max(minimum, clampHeight(gesture.height + event.clientY - gesture.start));
        preview(gesture.next);
      }}
      onPointerUp={(event) => {
        if (drag.current?.id === event.pointerId) setHeight(drag.current.next);
      }}
      onLostPointerCapture={() => {
        drag.current = null;
        preview(null);
      }}
      onKeyDown={(event) => {
        const next = { ArrowUp: height - 20, ArrowDown: height + 20, Home: minimum, End: maxHeight }[event.key];
        if (next == null) return;
        event.preventDefault();
        setHeight(Math.max(minimum, clampHeight(next)));
      }}
    />
  );
}
