const QUANTILES = [
  ["p75", 0.75],
  ["p90", 0.9],
  ["p95", 0.95],
  ["p99", 0.99],
];

const valid = (value) => Number.isFinite(value) && value >= 0;

export function percentiles(values) {
  const sorted = values.filter(valid).sort((a, b) => a - b);
  const count = sorted.length;
  if (!count)
    return { count, p50: null, p75: null, p90: null, p95: null, p99: null };
  const middle = Math.floor(count / 2);
  return {
    count,
    p50: count % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    ...Object.fromEntries(
      QUANTILES.map(([name, q]) => [name, sorted[Math.ceil(count * q) - 1]]),
    ),
  };
}

export const round1 = (value) =>
  value === null || value === undefined ? null : Number(value.toFixed(1));

export const METRICS_CATALOG = Object.freeze(
  [
    ["throughput", "マージ数", "count", "up", "期間内にマージされたタスク数。"],
    ["cycle.p50", "サイクルタイム P50", "minutes", "down", "タスク作成からマージまでの中央値。"],
    ["cycle.p75", "サイクルタイム P75", "minutes", "down", "タスク作成からマージまでの 75 パーセンタイル。"],
    ["cycle.p90", "サイクルタイム P90", "minutes", "down", "タスク作成からマージまでの 90 パーセンタイル。"],
    ["cycle.p95", "サイクルタイム P95", "minutes", "down", "タスク作成からマージまでの 95 パーセンタイル。"],
    ["cycle.p99", "サイクルタイム P99", "minutes", "down", "タスク作成からマージまでの 99 パーセンタイル。"],
    ["pr.p50", "PR 所要時間 P50", "minutes", "down", "PR 作成からマージまでの中央値。"],
    ["pr.p95", "PR 所要時間 P95", "minutes", "down", "PR 作成からマージまでの 95 パーセンタイル。"],
    ["firstPass", "初回合格率", "percent", "up", "最初のレビュー試行で合格した割合。"],
    ["ci.successRate", "CI 成功率", "percent", "up", "マージ後の main CI が確定したもののうち成功した割合。"],
    ["ci.failed", "CI 失敗数", "count", "down", "マージ後の main CI が失敗した件数。"],
    ["rework", "手戻り", "count", "down", "レビューで作業中へ差し戻された回数。"],
    ["stops", "停止", "count", "down", "停止されたタスク数。"],
    ["wip", "仕掛かり", "count", "neutral", "区間末時点で未完了のタスク数。"],
    ["arrivals", "到着", "count", "neutral", "作成されたタスク数。"],
    ["departures", "完了", "count", "neutral", "マージまたは停止で仕掛かりを離れたタスク数。"],
    ["dwell.p50", "工程滞在 P50", "minutes", "down", "工程に滞在した時間の中央値。"],
    ["dwell.p90", "工程滞在 P90", "minutes", "down", "工程に滞在した時間の 90 パーセンタイル。"],
  ].map(([id, label, unit, goodDirection, description]) =>
    Object.freeze({ id, label, unit, goodDirection, description }),
  ),
);
