import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import echarts from "./echarts.js";
import { useChartSync, useHover } from "./sync.jsx";

function gridRect(chart) {
  return chart.getModel()?.getComponent("grid", 0)?.coordinateSystem?.getRect() ?? null;
}

function startIndex(starts, ts) {
  let found = -1;
  for (let i = 0; i < starts.length; i++) if (starts[i] <= ts) found = i;
  return found;
}

export function axisPixel(chart, axis, ts) {
  if (!chart || chart.isDisposed() || ts == null) return null;
  const rect = gridRect(chart);
  if (!rect) return null;
  let x;
  if (axis.starts) {
    const i = startIndex(axis.starts, ts);
    if (i < 0) return null;
    x = chart.convertToPixel({ xAxisIndex: 0 }, i);
  } else {
    x = chart.convertToPixel({ xAxisIndex: 0 }, ts);
  }
  if (!Number.isFinite(x) || x < rect.x - 0.5 || x > rect.x + rect.width + 0.5) return null;
  return { x, top: rect.y, height: rect.height };
}

function Crosshair({ chart, axis, self }) {
  const hover = useHover();
  const at = hover.source !== self ? axisPixel(chart, axis, hover.ts) : null;
  if (!at) return null;
  return <div className="sync-crosshair" aria-hidden="true" style={{ left: Math.round(at.x) + "px", top: at.top + "px", height: at.height + "px" }} />;
}

const coarsePointer = window.matchMedia("(pointer: coarse)");
const subscribePointer = (callback) => {
  coarsePointer.addEventListener("change", callback);
  return () => coarsePointer.removeEventListener("change", callback);
};
const isCoarsePointer = () => coarsePointer.matches;

export function useCoarsePointer() {
  return useSyncExternalStore(subscribePointer, isCoarsePointer);
}

function scrollTooltipPosition([x, y], params, content, rect, { contentSize }) {
  const scroll = content.closest(".time-plot-scroll");
  const box = scroll.getBoundingClientRect();
  const chart = content.parentElement.getBoundingClientRect();
  const view = window.visualViewport;
  const left = Math.max(box.left, view.offsetLeft) - chart.left;
  const right = Math.min(box.left + scroll.clientWidth, view.offsetLeft + view.width) - chart.left;
  const top = Math.max(box.top, view.offsetTop) - chart.top;
  const bottom = Math.min(box.top + scroll.clientHeight, view.offsetTop + view.height) - chart.top;
  const beside = x > (left + right) / 2 ? x - contentSize[0] - 16 : x + 16;
  return [
    Math.max(left + 6, Math.min(beside, right - contentSize[0] - 6)),
    Math.max(top + 4, Math.min(y + 16, bottom - contentSize[1] - 4)),
  ];
}

export function TimePlot({ count, height, option, title, onSet, ...props }) {
  const coarse = useCoarsePointer();
  const viewport = useRef(null);
  const [available, setAvailable] = useState(0);
  const [ticks, setTicks] = useState([]);
  const width = Math.min(2048, 64 + count * 14);
  const overflow = coarse && available > 0 && width > available;
  const plotOption = useMemo(() => overflow
    ? {
        ...option,
        yAxis: { ...option.yAxis, position: "right", axisLabel: { ...option.yAxis.axisLabel, color: "transparent" } },
        tooltip: { ...option.tooltip, position: scrollTooltipPosition },
      }
    : option, [option, overflow]);

  useLayoutEffect(() => {
    const element = viewport.current;
    const measure = () => setAvailable(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (overflow) element.scrollLeft = element.scrollWidth;
  }, [overflow, available, width]);

  const updateScale = (chart) => {
    const axis = chart.getModel().getComponent("yAxis", 0).axis;
    setTicks(axis.getViewLabels().map(({ formattedLabel, tick }) => ({
      label: formattedLabel,
      top: chart.convertToPixel({ yAxisIndex: 0 }, tick.value),
    })));
  };

  const navigate = (event) => {
    const element = event.currentTarget;
    if (event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    element.scrollLeft = event.key === "Home" ? 0 : element.scrollWidth;
  };
  return (
    <div className={coarse ? "time-plot-touch" : undefined}>
      {overflow && <div className="time-plot-hint" aria-hidden="true">↔ 横にスクロール</div>}
      <div className={overflow ? "time-plot-window" : undefined}>
        <div
          ref={viewport}
          data-plot-width={overflow ? available : undefined}
          className={overflow ? "time-plot-scroll" : undefined}
          role={overflow ? "region" : undefined}
          aria-label={overflow ? title + "を横にスクロール" : undefined}
          tabIndex={overflow ? 0 : undefined}
          onKeyDown={overflow ? navigate : undefined}
        >
          <EChart
            {...props}
            option={plotOption}
            onSet={onSet}
            onLayout={overflow ? updateScale : undefined}
            height={overflow ? height - 36 : height}
            width={overflow ? width : undefined}
            pixelRatioLimit={coarse ? 2 : Infinity}
          />
        </div>
        {overflow && <div className="time-plot-scale" aria-hidden="true" style={{ color: option.yAxis.axisLabel.color }}>
          {ticks.map(({ label, top }) => <span key={top} style={{ top }}>{label}</span>)}
        </div>}
      </div>
    </div>
  );
}

export default function EChart({ option, height, width, pixelRatioLimit = Infinity, label, axis, events, onSet, onLayout, className = "", children, ...rest }) {
  const node = useRef(null);
  const [chart, setChart] = useState(null);
  const self = useRef(Symbol("chart")).current;
  const handlers = useRef(events);
  handlers.current = events;
  const layout = useRef(onLayout);
  layout.current = onLayout;
  const axisRef = useRef(axis);
  axisRef.current = axis;
  const { hover } = useChartSync();

  useEffect(() => {
    const el = node.current;
    const instance = echarts.init(el, null, { renderer: "canvas", devicePixelRatio: Math.min(window.devicePixelRatio || 2, pixelRatioLimit) });
    el.echart = instance;
    const resize = new ResizeObserver(() => {
      if (instance.isDisposed()) return;
      instance.resize();
      if (gridRect(instance)) layout.current?.(instance);
    });
    resize.observe(el);
    const leave = () => {
      if (hover.get().source === self) hover.set(null, null);
    };
    instance.getZr().on("mousemove", (event) => {
      const current = axisRef.current;
      const point = [event.offsetX, event.offsetY];
      if (!current || !instance.containPixel({ gridIndex: 0 }, point)) return leave();
      const value = instance.convertFromPixel({ xAxisIndex: 0 }, point[0]);
      const ts = current.starts ? current.starts[Math.max(0, Math.min(current.starts.length - 1, Math.round(value)))] : value;
      hover.set(Number.isFinite(ts) ? ts : null, self);
    });
    instance.getZr().on("globalout", leave);
    for (const name of ["click", "brush", "brushEnd", "mouseover", "mouseout"])
      instance.on(name, (event) => handlers.current?.[name]?.(event, instance));
    setChart(instance);
    return () => {
      resize.disconnect();
      if (hover.get().source === self) hover.set(null, null);
      delete el.echart;
      instance.dispose();
    };
  }, [hover, self, pixelRatioLimit]);

  useLayoutEffect(() => {
    chart?.resize();
  }, [chart, width]);

  useLayoutEffect(() => {
    if (!chart || !option) return;
    chart.setOption(option, { notMerge: true });
    onSet?.(chart);
    layout.current?.(chart);
  }, [chart, option]);

  return (
    <div className={"echart-wrap " + className} style={{ height, width }} {...rest}>
      <div ref={node} className="echart" data-echart="" role="img" aria-label={label} style={{ height }} />
      {chart && axis && <Crosshair chart={chart} axis={axis} self={self} />}
      {children}
    </div>
  );
}
