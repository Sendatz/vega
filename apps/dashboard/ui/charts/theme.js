import { useSyncExternalStore } from "react";

const tokens = {
  ink: "--ink-primary",
  ink2: "--ink-secondary",
  ink3: "--ink-tertiary",
  surface: "--surface-container-lowest",
  surfaceHigh: "--surface-container-highest",
  surfaceRaised: "--surface-raised",
  track: "--surface-container",
  border: "--border-subtle",
  grid: "--chart-grid",
  axis: "--chart-axis",
  primary: "--chart-primary",
  previous: "--chart-previous",
  negative: "--chart-negative",
  reference: "--chart-reference",
  cursor: "--chart-cursor",
  accent: "--accent",
};

let probe = null;
let pixel = null;
let snapshot = null;
const listeners = new Set();

function rgba(css) {
  probe.style.color = "";
  probe.style.color = css;
  const computed = getComputedStyle(probe).color;
  pixel.clearRect(0, 0, 1, 1);
  pixel.fillStyle = "#000";
  pixel.fillStyle = computed;
  pixel.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = pixel.getImageData(0, 0, 1, 1).data;
  return a === 255 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(3))})`;
}

function build() {
  if (!probe) {
    probe = document.createElement("span");
    probe.setAttribute("aria-hidden", "true");
    probe.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none";
    document.body.append(probe);
    pixel = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  }
  const cache = new Map();
  const color = (css) => {
    if (css == null) return undefined;
    if (!cache.has(css)) cache.set(css, rgba(css));
    return cache.get(css);
  };
  const theme = { color, font: getComputedStyle(document.body).fontFamily };
  for (const [key, name] of Object.entries(tokens)) theme[key] = color(`var(${name})`);
  const [r, g, b] = theme.surface.match(/\d+/g).map(Number);
  theme.dark = 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
  return theme;
}

function refresh() {
  snapshot = build();
  for (const listener of listeners) listener();
}

let media = null;
let observer = null;

function subscribe(listener) {
  listeners.add(listener);
  if (listeners.size === 1) {
    media = matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", refresh);
    observer = new MutationObserver(refresh);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      media.removeEventListener("change", refresh);
      observer.disconnect();
    }
  };
}

function current() {
  snapshot ??= build();
  return snapshot;
}

export function useChartTheme() {
  return useSyncExternalStore(subscribe, current);
}

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

export function axisStyle(theme) {
  return {
    axisLine: { show: true, lineStyle: { color: theme.grid } },
    axisTick: { show: false },
    axisLabel: { color: theme.axis, fontSize: 12.5, fontFamily: theme.font, hideOverlap: true },
    splitLine: { show: false, lineStyle: { color: theme.grid } },
  };
}

export function baseOption(theme) {
  return {
    animation: false,
    backgroundColor: "transparent",
    textStyle: { fontFamily: theme.font, color: theme.ink2 },
    tooltip: {
      confine: true,
      transitionDuration: 0,
      backgroundColor: "transparent",
      borderWidth: 0,
      padding: 0,
      extraCssText: "box-shadow:none;",
      className: "echart-tooltip",
    },
  };
}
