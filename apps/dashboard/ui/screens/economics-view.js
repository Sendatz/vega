import { exactTime, pct } from "../format.js";
import { hrefFor, screenHref } from "../url-state.js";

export const cohortOptions = [["all", "全体"], ["bug", "不具合"], ["change", "変更"]];
export const isCohort = (value) => cohortOptions.some(([key]) => key === value);

const unrecordedModel = "モデル未記録";

const usd = (value) => "$" + value.toFixed(2);
const minutes = (value) => (value == null ? "—" : value + " 分");
const taskHref = (task, params) => (task ? hrefFor({ task }, { screen: "analytics", params }) : null);

export function modelRows(models, cohort, params) {
  return (models ?? []).flatMap((model) => {
    const figures = cohort === "all" ? model : model.cohorts?.[cohort];
    if (!figures || !(figures.attempts || figures.successfulOutcomes)) return [];
    const covered = figures.completeCostCoverage && figures.costedAttempts > 0;
    return [{
      key: model.model + "|" + (model.harness ?? ""),
      model: model.model,
      harness: model.harness ?? null,
      href: model.model === unrecordedModel ? null : screenHref("tasks", { "f.model": model.model }, params),
      attempts: figures.attempts,
      successfulOutcomes: figures.successfulOutcomes,
      failedRetries: figures.failedRetries,
      costed: figures.costedAttempts + " / " + figures.attempts,
      total: covered && figures.totalUsd != null ? usd(figures.totalUsd) : "未計測",
      failed: !covered ? "未計測" : cohort !== "all" ? (figures.failedRetries === 0 ? usd(0) : "—")
        : figures.failedUsd != null ? usd(figures.failedUsd) : "未計測",
      perSuccess: !covered ? "未計測" : figures.costPerSuccessUsd != null ? usd(figures.costPerSuccessUsd) : "—",
    }];
  });
}

export function interventionView(data, params) {
  if (data?.status !== "measured") return { measured: false, facts: [], recent: [] };
  const onlyOpen = !data.closedCount && data.openCount > 0;
  return {
    measured: true,
    facts: [
      ["介入率", pct(data.interventionRate)],
      ["対象", data.intervenedTasks + " / " + data.totalTasks + " 件"],
      ["合計分数", onlyOpen ? "—" : minutes(data.totalMinutes)],
      ["P50", minutes(data.p50Minutes)],
      ["進行中", data.openCount + " 件"],
    ],
    recent: (data.recent ?? []).map((item) => ({
      id: item.id,
      taskId: item.taskId,
      href: taskHref(item.taskId, params),
      operator: item.operator,
      startedAt: exactTime(item.startedAt),
      duration: item.endedAt == null && item.durationMinutes == null ? "進行中" : minutes(item.durationMinutes),
      note: [item.causeId, item.reason, item.outcome].filter(Boolean).join(" · "),
    })),
  };
}

export function regressionView(window, params) {
  const mature = window?.matureTasks ?? 0;
  const immature = window?.immatureTasks ?? 0;
  if (window?.status === "measured")
    return {
      badge: null,
      rate: pct(window.rate),
      detail: window.regressedTasks + " / " + mature + " 件が回帰 · 未成熟 " + immature + " 件",
      items: (window.items ?? []).map((item) => ({
        id: item.id,
        label: item.taskId ?? "PR #" + item.prNumber,
        href: taskHref(item.taskId, params),
        summary: [item.prNumber != null && "PR #" + item.prNumber, item.causeId, item.summary].filter(Boolean).join(" · "),
      })),
    };
  if (window?.status === "insufficient-maturity")
    return { badge: "観測期間未達", rate: null, detail: "成熟 " + mature + " 件 · 未成熟 " + immature + " 件", items: [] };
  return { badge: "未計測", rate: null, detail: "成熟 " + mature + " 件 / 未成熟 " + immature + " 件", items: [] };
}

export function causeRows(causes, params) {
  return (causes ?? []).map((cause) => ({
    causeId: cause.causeId,
    count: cause.count,
    breakdown: "介入 " + cause.interventions + " / 回帰 " + cause.regressions + " / 履歴 " + cause.trailCount,
    searchHref: cause.taskIds?.length ? screenHref("tasks", { ids: cause.taskIds.join(",") }, params) : null,
    tasks: (cause.taskIds ?? []).map((id) => ({ id, href: taskHref(id, params) })),
  }));
}
