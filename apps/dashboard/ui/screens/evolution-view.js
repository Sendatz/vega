import { exactTime, pct } from "../format.js";
import { hrefFor, screenHref } from "../url-state.js";

export const layerNames = {
  design: "設計・契約",
  types: "型検査",
  "static-rules": "静的ルール",
  "runtime-checks": "実行時テスト",
  "formal-models": "形式検証",
  review: "独立レビュー",
  production: "マージ後・本番",
};

export const detectorStatusNames = {
  promoted: { label: "昇格済", tone: "good" },
  backtested: { label: "検証済", tone: "neutral" },
  fixed: { label: "修正済", tone: "good" },
  open: { label: "未対策", tone: "warn" },
};

const sourceNames = {
  tasks: "タスク記録",
  reviews: "レビュー記録",
  interventions: "介入記録",
  regressions: "回帰記録",
  backtests: "バックテスト記録",
  structuralFixes: "構造的修正記録",
  githubRuns: "GitHub の CI 実行",
  gitHistory: "git 履歴",
};

const known = (value, format = String) => (value == null ? "未計測" : format(value));
const tasksHref = (ids, params) => (ids?.length ? screenHref("tasks", { ids: ids.join(",") }, params) : null);
const taskHref = (task, params) => (task ? hrefFor({ task }, { screen: "analytics", params }) : null);

export function heldLabel(item) {
  if (item.held === true) return { label: "再発なし", tone: "good" };
  if (item.held === false) return { label: "修正後に再発 " + item.postFixOccurrences + " 件", tone: "bad" };
  return { label: "履歴範囲外（未検証）", tone: "neutral" };
}

export function pyramidView(pyramid, params) {
  const layers = pyramid?.layers ?? [];
  const summary = pyramid?.summary ?? {};
  const byLayer = new Map(layers.map((layer) => [layer.layer, layer]));
  const max = Math.max(1, ...layers.map((layer) => layer.count ?? 0));
  const rows = Object.entries(layerNames).map(([key, label]) => {
    const layer = byLayer.get(key);
    const measured = layer != null && layer.available !== false && layer.count != null;
    return {
      layer: key,
      label,
      count: measured ? layer.count : null,
      countText: measured ? layer.count + " 件" : "未計測",
      share: measured ? pct(layer.sharePct) : "—",
      width: measured ? (layer.count * 100) / max : 0,
      taskCount: measured ? layer.taskCount : null,
      linked: measured && layer.taskCount > (layer.taskIds?.length ?? 0) ? layer.taskIds.length : null,
      href: measured ? tasksHref(layer.taskIds, params) : null,
    };
  });
  const breakdown = summary.productionBreakdown;
  const regressionNote = breakdown?.regressionsAvailable === false ? "回帰記録: 未計測" : null;
  return {
    rows,
    regressionNote,
    facts: [
      ["シフトレフト率", known(summary.shiftLeftPct, pct)],
      ["マージ前の捕捉", known(summary.totalPreMergeCatches, (n) => n + " 件")],
      ["独立レビューの捕捉", known(summary.reviewCatches, (n) => n + " 件")],
      ["マージ後・本番", known(summary.productionLeaks, (n) => n + " 件")],
      ["回帰記録", known(breakdown?.recordedRegressions, (n) => n + " 件")],
      ["マージ後 CI 失敗", known(breakdown?.postMergeCiFailures, (n) => n + " 件" + (breakdown.githubRunsTruncated ? "（取得上限あり）" : ""))],
    ],
  };
}

export function recurringView(causes, params) {
  return (causes ?? []).map((cause) => ({
    id: cause.id,
    count: cause.count,
    breakdown: "回帰 " + cause.sources.regressions + " / 介入 " + cause.sources.interventions + " / git " + cause.sources.gitCorrections,
    layer: layerNames[cause.recommendedLayer] ?? cause.recommendedLayer,
    status: detectorStatusNames[cause.detectorStatus] ?? { label: cause.detectorStatus, tone: "neutral" },
    href: tasksHref(cause.taskIds, params),
    taskCount: cause.taskIds?.length ?? 0,
    summary: cause.latestSummary,
  }));
}

export function backtestView(data) {
  if (data?.status !== "measured") return { measured: false, facts: [], items: [] };
  return {
    measured: true,
    facts: [
      ["誤検知率", pct(data.falsePositiveRate)],
      ["見逃し率", pct(data.falseNegativeRate)],
      ["昇格ルール", data.promotedRules + " 件"],
      ["サンプル合計", data.totalSamples + " 件"],
      ["実行", data.passedRuns + " / " + data.windowRuns + " 回が合格"],
    ],
    items: data.items.map((item) => ({
      key: item.id ?? item.ruleId + item.recordedAt,
      ruleId: item.ruleId,
      causeId: item.causeId ?? null,
      at: exactTime(item.recordedAt),
      passed: item.passed,
      promoted: item.promoted,
      detail: "サンプル " + item.sampleCount + " · 誤検知 " + item.falsePositives + " · 見逃し " + item.falseNegatives,
    })),
  };
}

export function fixesView(data, params) {
  if (data?.status !== "measured") return { measured: false, facts: [], items: [] };
  return {
    measured: true,
    facts: Object.entries(data.byLayer).map(([layer, count]) => [layerNames[layer] ?? layer, count + " 件"]),
    items: data.items.map((item) => ({
      id: item.id,
      causeId: item.causeId,
      layer: layerNames[item.layer] ?? item.layer,
      summary: [item.prNumber != null && "PR #" + item.prNumber, item.summary].filter(Boolean).join(" · "),
      at: exactTime(item.recordedAt),
      held: heldLabel(item),
      href: tasksHref(item.postFixTaskIds, params),
      tasks: (item.postFixTaskIds ?? []).map((id) => ({ id, href: taskHref(id, params) })),
    })),
  };
}

export function normalizationView(normalization) {
  if (!normalization) return null;
  const missing = Object.entries(normalization.sources ?? {}).filter(([, present]) => !present).map(([key]) => sourceNames[key] ?? key);
  const truncated = [
    normalization.gitCoverage?.shallow ? "git 履歴が浅いクローン" : normalization.gitCoverage?.truncated && "git 履歴の打ち切り",
    normalization.githubRunsTruncated && "GitHub の CI 実行の打ち切り",
  ].filter(Boolean);
  return {
    comparable: normalization.comparable ? { label: "比較可能", tone: "good" } : { label: "正規化未完了", tone: "warn" },
    facts: [
      ["単位", normalization.unit === "prevention-event" ? "防止イベント" : normalization.unit],
      ["期間", normalization.windowDays + " 日"],
      ["母数タスク", known(normalization.denominatorTasks, (n) => n + " 件")],
      ["マージ済み", known(normalization.mergedTasks, (n) => n + " 件")],
    ],
    missing: missing.length ? missing.join("、") : "なし",
    truncated: truncated.length ? truncated.join("、") : "なし",
  };
}
