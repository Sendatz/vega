import { percentiles } from "./stats.mjs";

const validMinutes = (value) => Number.isFinite(value) && value >= 0;

function latency(values) {
  const { count, p50, p95 } = percentiles(values);
  return { count, p50, p95 };
}

function rollingCounts(merges, from, to) {
  const span = Math.floor((to - from) / 4);
  if (!span) return [];
  const steps = Math.min(24, to - from - span);
  const events = merges.map((row) => ({
    at: Date.parse(row.mergedAt),
    ci: row.ci,
  }));
  return Array.from({ length: steps + 1 }, (_, index) => {
    const start = from + Math.floor(((to - from - span) * index) / steps);
    const end = start + span;
    const window = events.filter(({ at }) => at >= start && at < end);
    const failed = window.filter(({ ci }) => ci === "failure").length;
    const completed =
      failed + window.filter(({ ci }) => ci === "success").length;
    return {
      from: start,
      to: end,
      merged: window.length,
      completed,
      failed: completed ? failed : null,
    };
  });
}

export function health({ rows, attempts, ci, from, to }) {
  const merged = rows.filter((row) => row.inWindow);
  const active = rows.filter((row) => row.active);
  const ages = active.map((row) => row.stageMinutes).filter(validMinutes);
  const completed = ci ? ci.success + ci.failed : 0;
  return {
    merged: merged.length,
    mergesPerDay: to > from ? (merged.length * 86400000) / (to - from) : null,
    attempts: attempts.length,
    rolling: rollingCounts(merged, from, to),
    cycle: latency(merged.map((row) => row.minutes)),
    pr: latency(merged.map((row) => row.prMinutes)),
    wip: {
      total: active.length,
      measured: ages.length,
      stale: ages.filter((age) => age >= 1440).length,
    },
    ci: {
      completed,
      success: ci?.success ?? null,
      failed: ci?.failed ?? null,
      pending: ci?.pending ?? null,
      unknown: merged.length - completed - (ci?.pending ?? 0),
      successRate: completed ? (100 * ci.success) / completed : null,
      failureRate: completed ? (100 * ci.failed) / completed : null,
    },
  };
}

export function errorBudget({ completed, failed }, target) {
  if (!completed || !(target > 0 && target <= 100)) return null;
  const allowed = Math.floor(
    (completed * (1000 - Math.round(target * 10))) / 1000,
  );
  return { allowed, remaining: allowed - failed };
}
