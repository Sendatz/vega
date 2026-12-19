import { download } from "../data.js";
import echarts from "./echarts.js";

export function csvText(columns, rows) {
  const cell = (value) => {
    const plain = value == null ? "" : String(value);
    const safe = /^[\s\u0000-\u001f]*[=+@-]/u.test(plain) ? "'" + plain : plain;
    return '"' + safe.replaceAll('"', '""') + '"';
  };
  return (
    "﻿" +
    [columns.map((c) => c.label), ...rows.map((row) => columns.map((c) => row[c.key]))]
      .map((line) => line.map(cell).join(","))
      .join("\r\n") +
    "\r\n"
  );
}

export function chartSvg(chart, background) {
  const copy = echarts.init(null, null, { renderer: "svg", ssr: true, width: chart.getWidth(), height: chart.getHeight() });
  try {
    copy.setOption({ ...chart.getOption(), tooltip: [], brush: [], animation: false, backgroundColor: background });
    return copy.renderToSVGString();
  } finally {
    copy.dispose();
  }
}

export function downloadSvg(chart, name, background) {
  download(name + ".svg", chartSvg(chart, background), "image/svg+xml;charset=utf-8");
}

export function downloadPng(chart, name, background) {
  const url = chart.getDataURL({ type: "png", pixelRatio: 2, backgroundColor: background });
  const binary = atob(url.slice(url.indexOf(",") + 1));
  download(name + ".png", Uint8Array.from(binary, (c) => c.charCodeAt(0)), "image/png");
}
