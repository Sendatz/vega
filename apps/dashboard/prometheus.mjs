import { buildEconomics } from "./economics-v2.mjs";
import { buildEvolution } from "./evolution-v2.mjs";
import { selectEvidence } from "./explore.mjs";
import { indexEvidence } from "./metrics.mjs";
import { buildLive, enrichRows, seriesSources } from "./series-v2.mjs";
import { METRICS_CATALOG, percentiles, round1 } from "./stats.mjs";

const DAY = 86_400_000;
const TIMING_KINDS = ["test", "gate", "ci", "wait"];

export const prometheusContentType = "text/plain; version=0.4.4; charset=utf-8";
export const prometheusWindows = Object.freeze([
  Object.freeze({ label: "1d", ms: DAY }),
  Object.freeze({ label: "7d", ms: 7 * DAY }),
  Object.freeze({ label: "30d", ms: 30 * DAY }),
]);

const time = (value) => (typeof value === "number" ? value : Date.parse(value));
const valid = (value) => Number.isFinite(value) && value >= 0;
const catalog = new Map(METRICS_CATALOG.map((metric) => [metric.id, metric]));

const sum = (values) => values.reduce((total, value) => total + value, 0);
const dollars = (value) => Number(value.toFixed(4));

function costs(models) {
  if (!models.length) return { perSuccess: null, failed: null };
  const successes = sum(models.map((row) => row.successfulOutcomes));
  const priced = models.every((row) => row.totalUsd !== null);
  return {
    perSuccess: priced && successes ? dollars(sum(models.map((row) => row.totalUsd)) / successes) : null,
    failed: models.every((row) => row.failedUsd !== null) ? dollars(sum(models.map((row) => row.failedUsd))) : null,
  };
}

function intervention({ interventions }) {
  const unmeasured = interventions.openCount > 0 && interventions.closedCount === 0;
  return {
    tasks: interventions.intervenedTasks,
    minutes: unmeasured ? null : interventions.totalMinutes,
    rate: interventions.interventionRate,
  };
}

function defense({ pyramid }) {
  return {
    shiftLeft: pyramid.summary.shiftLeftPct,
    layers: pyramid.layers.filter(({ layer }) => layer !== "production"),
  };
}

export function buildPrometheusMetrics({
  records = [],
  samples = [],
  timingSamples = [],
  prs = null,
  runs = null,
  index,
  sources,
  rows,
  now = Date.now(),
  staleMinutes = 1440,
  availability = {},
  truncatedFeeds = {},
  githubSyncedAt = null,
  economics = {},
  holds = null,
} = {}) {
  if (!Number.isFinite(now)) throw new RangeError("Invalid snapshot time");
  const resolvedIndex = index ?? indexEvidence(records, samples, prs, runs);
  const resolvedRows = rows ?? enrichRows(resolvedIndex.rows, records, resolvedIndex.recordById);
  const resolvedSources = sources ?? seriesSources(records, samples, prs, runs, resolvedIndex);
  const truncated = {
    prs: truncatedFeeds.prs === true,
    runs: truncatedFeeds.runs === true,
  };
  const githubAvailable = availability.github ?? (Array.isArray(prs) && Array.isArray(runs));
  const available = {
    tasks: availability.tasks ?? false,
    reviews: availability.reviews ?? false,
    github: githubAvailable && !truncated.prs && !truncated.runs,
  };
  for (const name of ["interventions", "regressions", "executions"])
    available[name] = availability[name] ?? economics.availability?.[name] ?? Array.isArray(economics[name]);
  available.holds = availability.holds ?? Array.isArray(holds);
  const economicsFor = (from) => buildEconomics({
    ...economics,
    records,
    rows: selectEvidence({ rows: resolvedRows, attempts: [] }, from, now, now).rows,
    samples,
    availability: available,
    from,
    to: now,
    observedNow: now,
  });
  const mergesAvailable = !truncated.prs && (available.tasks || Array.isArray(prs));
  const windows = prometheusWindows.map(({ label, ms }) => {
    const from = now - ms;
    const within = (value) => {
      const at = time(value);
      return Number.isFinite(at) && at >= from && at < now;
    };
    const merges = (resolvedSources.merge ?? []).filter((event) => within(event.t));
    const cycles = merges.map((event) => event.cycle).filter(valid);
    const cycle = percentiles(cycles);
    const trials = (resolvedSources.trial ?? []).filter((event) => within(event.t));
    const passed = trials.filter((event) => event.ok).length;
    const spend = economicsFor(from);
    const ciCount = (status) => merges.filter((event) => event.ci === status).length;
    const success = ciCount("success");
    const failed = ciCount("failure");
    const completed = success + failed;
    const timings = TIMING_KINDS.flatMap((kind) => {
      const seconds = [];
      let failures = 0;
      for (const sample of timingSamples) {
        if (sample.kind !== (kind === "wait" ? "ci" : kind) || !within(sample.at)) continue;
        const durationMs = kind === "wait" ? sample.waitMs : sample.durationMs;
        if (!valid(durationMs)) continue;
        seconds.push(durationMs / 1000);
        if (sample.status === "fail" || sample.status === "error") failures++;
      }
      const { count, p50, p95 } = percentiles(seconds);
      return count ? [{ kind, count, failures, p50, p95 }] : [];
    });
    return {
      label,
      timings,
      intervention: available.tasks && available.interventions ? intervention(spend) : null,
      cost: available.executions && available.reviews ? costs(spend.models) : null,
      defense: available.tasks
        ? defense(buildEvolution({ records, availability: { tasks: true }, from, to: now }))
        : null,
      merged: mergesAvailable ? merges.length : null,
      mergesPerDay: mergesAvailable ? Number(((merges.length * DAY) / ms).toFixed(3)) : null,
      cycleSeconds: mergesAvailable && cycle.count
        ? { p50: round1(cycle.p50 * 60), p95: round1(cycle.p95 * 60) }
        : null,
      firstPassPercent: available.reviews && trials.length
        ? round1((passed * 100) / trials.length)
        : null,
      ci: available.github
        ? {
            completed,
            failed,
            pending: ciCount("pending"),
            unknown: merges.length - completed - ciCount("pending"),
            successRate: completed ? round1((success * 100) / completed) : null,
          }
        : null,
    };
  });
  return {
    now,
    staleMinutes,
    availability: available,
    githubSyncedAt,
    holds: available.holds ? (holds ?? []).filter((hold) => !hold.resolved && !hold.resolvedAt).length : null,
    regressions: available.tasks && available.regressions
      ? economicsFor(now - prometheusWindows.at(-1).ms).regressions
      : null,
    live: available.tasks
      ? buildLive({
          rows: selectEvidence({ rows: resolvedRows, attempts: [] }, 0, now, now).rows,
          staleMinutes,
          now,
        })
      : null,
    windows,
  };
}

const escapeHelp = (value) => String(value).replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
const escapeLabel = (value) =>
  String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
const labelText = (labels) => {
  const entries = Object.entries(labels);
  return entries.length
    ? "{" + entries.map(([key, value]) => key + '="' + escapeLabel(value) + '"').join(",") + "}"
    : "";
};

function gauge(lines, name, help, samples) {
  const present = samples.filter((sample) => Number.isFinite(sample.value));
  if (!present.length) return;
  lines.push("# HELP " + name + " " + escapeHelp(help));
  lines.push("# TYPE " + name + " gauge");
  for (const sample of present)
    lines.push(name + labelText(sample.labels ?? {}) + " " + sample.value);
}

const definition = (id) => catalog.get(id)?.description ?? id;
const rollingCopy = (copy) =>
  "Rolling-window aggregate ending at the exporter snapshot time. The window label is the lookback length. " + copy;
const rolling = (id) => rollingCopy(definition(id));

export function renderPrometheusMetrics(snapshot) {
  const lines = [];
  gauge(
    lines,
    "vega_metrics_source_available",
    "Whether an input source was readable and complete in this cache snapshot. 1 means available and 0 means unavailable or incomplete.",
    Object.entries(snapshot.availability).map(([source, available]) => ({
      value: available ? 1 : 0,
      labels: { source },
    })),
  );
  if (snapshot.live) {
    gauge(lines, "vega_live_work_items", "Current unfinished Vega work items.", [
      { value: snapshot.live.active },
    ]);
    gauge(lines, "vega_live_work_items_with_active_run", "Current unfinished Vega work items with an active runner.", [
      { value: snapshot.live.activeRun },
    ]);
    gauge(lines, "vega_stale_work_items", "Current unfinished Vega work items whose stage age is at or above the stale threshold.", [
      { value: snapshot.live.stale },
    ]);
    gauge(lines, "vega_unmeasured_work_items", "Current unfinished Vega work items without a measurable stage age.", [
      { value: snapshot.live.unmeasured },
    ]);
    gauge(lines, "vega_stale_threshold_seconds", "Configured stage-age threshold for stale work, in seconds.", [
      { value: snapshot.staleMinutes * 60 },
    ]);
  }
  const windows = snapshot.windows;
  gauge(
    lines,
    "vega_merged_pull_requests",
    rolling("throughput") + " Unit: count.",
    windows.map((window) => ({ value: window.merged, labels: { window: window.label } })),
  );
  gauge(
    lines,
    "vega_merge_throughput_per_day",
    rolling("throughput") + " Unit: merges per day normalized over the labeled window.",
    windows.map((window) => ({ value: window.mergesPerDay, labels: { window: window.label } })),
  );
  gauge(
    lines,
    "vega_cycle_time_seconds",
    rollingCopy("Cycle time from task creation to merge. The percentile label selects the statistic. p50 is the median. p95 is the 95th percentile.") + " Unit: seconds.",
    windows.flatMap((window) =>
      ["p50", "p95"].map((quantile) => ({
        value: window.cycleSeconds?.[quantile],
        labels: { percentile: quantile, window: window.label },
      })),
    ),
  );
  gauge(
    lines,
    "vega_first_pass_rate_percent",
    rolling("firstPass") + " Unit: percent.",
    windows.map((window) => ({ value: window.firstPassPercent, labels: { window: window.label } })),
  );
  gauge(
    lines,
    "vega_ci_success_rate_percent",
    rolling("ci.successRate") + " Unit: percent.",
    windows.map((window) => ({ value: window.ci?.successRate, labels: { window: window.label } })),
  );
  for (const [name, field, copy] of [
    ["vega_ci_completed", "completed", "Count of merge-linked CI outcomes that reached success or failure."],
    ["vega_ci_failed", "failed", "Count of merge-linked CI outcomes that failed."],
    ["vega_ci_pending", "pending", "Count of merge-linked CI outcomes that are still pending."],
    ["vega_ci_unknown", "unknown", "Count of merge-linked CI outcomes whose result is unknown or missing."],
  ])
    gauge(
      lines,
      name,
      rollingCopy(copy) + " Unit: count of merge-linked CI outcomes.",
      windows.map((window) => ({ value: window.ci?.[field], labels: { window: window.label } })),
    );
  const timings = windows.flatMap((window) =>
    (window.timings ?? []).map(({ kind, ...stats }) => ({ ...stats, labels: { kind, window: window.label } })),
  );
  gauge(lines, "vega_timing_samples", rollingCopy("Count of observations with a measured duration."),
    timings.map(({ count, labels }) => ({ value: count, labels })));
  gauge(lines, "vega_timing_failures", rollingCopy("Count of measured observations with a fail or error outcome."),
    timings.map(({ failures, labels }) => ({ value: failures, labels })));
  gauge(lines, "vega_timing_duration_seconds", rollingCopy("Median and 95th percentile duration in seconds."),
    timings.flatMap(({ labels, p50, p95 }) => [
      { value: p50, labels: { kind: labels.kind, percentile: "p50", window: labels.window } },
      { value: p95, labels: { kind: labels.kind, percentile: "p95", window: labels.window } },
    ]));
  if (snapshot.holds !== null) {
    gauge(lines, "vega_automation_hold_active", "1 when at least one automation hold is unresolved, otherwise 0.", [
      { value: Math.min(snapshot.holds, 1) },
    ]);
    gauge(lines, "vega_active_automation_holds", "Count of unresolved automation holds.", [{ value: snapshot.holds }]);
  }
  for (const [name, group, field, copy] of [
    ["vega_human_intervention_tasks", "intervention", "tasks", "Count of tasks with human intervention."],
    ["vega_human_intervention_minutes", "intervention", "minutes", "Measured minutes of ended human interventions."],
    ["vega_human_intervention_rate_percent", "intervention", "rate", "Percentage of tasks with human intervention."],
    ["vega_cost_per_success_usd", "cost", "perSuccess", "Recorded cost in USD per successful outcome, only with complete cost coverage."],
    ["vega_failed_retry_cost_usd", "cost", "failed", "Recorded cost in USD of attempts that did not pass, only when all of them are priced."],
    ["vega_shift_left_rate_percent", "defense", "shiftLeft", "Percentage of pre-merge catches made by design or mechanical layers."],
  ])
    gauge(lines, name, rollingCopy(copy),
      windows.map((window) => ({ value: window[group]?.[field], labels: { window: window.label } })));
  gauge(lines, "vega_defense_catches", rollingCopy("Catches attributed to each pre-merge defense layer by task history."),
    windows.flatMap((window) => (window.defense?.layers ?? []).map(({ layer, count }) =>
      ({ value: count, labels: { layer, window: window.label } }))));
  const cohorts = [["7d", snapshot.regressions?.window7d], ["30d", snapshot.regressions?.window30d]];
  for (const [name, field, copy] of [
    ["vega_regression_mature_tasks", "matureTasks", "Merged tasks old enough to judge for regressions"],
    ["vega_regression_rate_percent", "rate", "Percentage of mature merged tasks with a regression"],
  ])
    gauge(lines, name, copy + " within the cohort period, over the 30-day lookback ending at the snapshot time.",
      cohorts.map(([cohort, result]) => ({ value: result?.[field], labels: { cohort } })));
  const syncedAt = Date.parse(snapshot.githubSyncedAt);
  gauge(lines, "vega_github_sync_timestamp_seconds", "Unix timestamp of the cached GitHub synchronization used by this snapshot, in seconds.", [
    { value: snapshot.availability.github && Number.isFinite(syncedAt) ? Math.floor(syncedAt / 1000) : null },
  ]);
  return lines.join("\n") + "\n";
}
