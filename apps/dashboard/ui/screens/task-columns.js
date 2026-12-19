import { ciNames, duration, exactTime, stageNames, time } from "../format.js";

export const epoch = (value) => typeof value === "number" ? value : Date.parse(value);
export const dateText = (value) => Number.isFinite(epoch(value)) ? time(value) : "—";
const stageRanks = new Map(Object.keys(stageNames).map((key, index) => [key, index]));
const column = (key, label, format, value = (row) => row[key]) => ({ key, label, format, value });

export const taskColumns = [
  column("title", "タスク"),
  column("createdAt", "作成日時", dateText),
  column("stage", "状態", null, (row) => stageRanks.get(row.stage)),
  column("pr", "PR", (value) => "#" + value),
  column("ci", "CI", (value) => ciNames[value] ?? value),
  column("stageMinutes", "現工程", duration),
  column("totalMinutes", "総経過", duration),
  column("minutes", "サイクル", duration),
  column("prMinutes", "PR 所要時間", duration),
  column("failures", "差し戻し"),
  column("at", "更新", dateText),
  column("mergedAt", "マージ日時", dateText),
  column("gateLabels", "ゲート", null, (row) => row.gateLabels?.length ? row.gateLabels.join(", ") : null),
  column("parentPr", "親 PR", (value) => "#" + value),
  column("owner", "担当"),
  column("model", "モデル"),
];

export const reviewColumns = [
  column("id", "実行"),
  column("jobId", "ジョブ"),
  column("title", "タスク", null, (row) => row.task?.title),
  column("createdAt", "作成日時", dateText, (row) => row.task?.createdAt),
  column("attempt", "試行"),
  column("passed", "結果"),
  column("model", "モデル"),
  column("at", "日時", dateText),
];

export const defaultTaskColumns = ["title", "createdAt", "stage", "stageMinutes", "totalMinutes", "at"];
export const defaultReviewColumns = ["id", "jobId", "attempt", "passed", "model", "at"];
export const pageSizes = [10, 25, 50, 100];
const dates = new Set(["createdAt", "at", "mergedAt"]);
const collator = new Intl.Collator("ja", { numeric: true });

export function sortRows(rows, column, direction) {
  function value(row) {
    const raw = column.value(row);
    if (raw == null || raw === "") return null;
    const key = dates.has(column.key) ? epoch(raw) : raw;
    return Number.isNaN(key) ? null : key;
  }
  return rows.map((row) => ({ row, key: value(row) })).sort((a, b) => {
    if (a.key == null || b.key == null) return (a.key == null) - (b.key == null);
    const order = typeof a.key === "string" ? collator.compare(a.key, b.key) : Number(a.key) - Number(b.key);
    return order * (direction === "asc" ? 1 : -1);
  }).map(({ row }) => row);
}

export function cellText(column, row) {
  const value = column.value(row);
  return value == null ? "—" : column.format?.(value) ?? value;
}

export function cellTooltip(column, row) {
  const value = column.value(row);
  return dates.has(column.key) && Number.isFinite(epoch(value)) ? exactTime(value) : undefined;
}
