import { percentiles, round1 } from "./stats.mjs";

const DAY = 86_400_000;
const MAX_RECENT = 20;
const UNRECORDED = "モデル未記録";
const stableCause = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const invariantLine = /^Invariant:[ \t]*(.*?)[ \t]*$/gim;

const round4 = (value) => Number(value.toFixed(4));
const sum = (values) => values.reduce((total, value) => total + value, 0);
const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);
const usd = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
const prOf = (item) => item.landing?.prNumber ?? item.prNumber ?? item.pr ?? null;
const attemptKey = (row) => JSON.stringify([row.runId ?? null, row.jobId ?? null, row.attempt ?? null]);
const outcomeKey = (row) => JSON.stringify([row.runId ?? null, row.jobId ?? null]);

function taskLinks(records) {
  const byId = new Map(records.map((item) => [item.id, item]));
  const byPr = new Map(records.filter((item) => prOf(item) !== null).map((item) => [prOf(item), item]));
  return (row) => {
    for (const value of [row.taskId, row.runId, row.jobId]) {
      const item = byId.get(value) ?? byId.get(/\btask-\d+\b/.exec(value ?? "")?.[0]);
      if (item) return item;
    }
    return byPr.get(row.prNumber);
  };
}

const chargeUsd = ({ charge }) =>
  charge?.kind === "measured" || charge?.kind === "estimated" ? usd(charge.usd) : null;

function attemptCost(sample, executions) {
  const recorded = usd(sample?.costUsd);
  if (!executions?.length) return recorded;
  const amounts = executions.map(chargeUsd);
  if (amounts.includes(null)) return null;
  if (executions.some((row) => row.phase === "implementation")) return sum(amounts);
  return recorded === null ? null : recorded + sum(amounts);
}

function totals(attempts, unplacedSpend) {
  const known = attempts.filter(({ cost }) => cost !== null);
  const passed = attempts.filter((attempt) => attempt.passed);
  const successfulOutcomes = new Set(passed.map(({ outcome }) => outcome)).size;
  const completeCostCoverage = !unplacedSpend && attempts.length > 0 && known.length === attempts.length;
  const total = sum(known.map(({ cost }) => cost));
  return {
    attempts: attempts.length,
    passedAttempts: passed.length,
    failedRetries: attempts.length - passed.length,
    successfulOutcomes,
    costedAttempts: known.length,
    completeCostCoverage,
    totalUsd: completeCostCoverage ? round4(total) : null,
    costPerSuccessUsd: completeCostCoverage && successfulOutcomes > 0 ? round4(total / successfulOutcomes) : null,
  };
}

const distinct = (values) => [...new Set(values.filter(Boolean))];
const only = (values) => {
  const found = distinct(values);
  return found.length === 1 ? found[0] : null;
};
const cohortOf = (task) => (task?.kind === "bug" || task?.kind === "change" ? task.kind : "other");
const modelName = (value) => (text(value) === UNRECORDED ? null : text(value));
const implementationRows = (rows) => rows.filter((row) => row.phase === "implementation");
const implementerModels = (rows) => distinct(implementationRows(rows).map((row) => modelName(row.model?.observed)));

function implementerModel(sample, rows, peers, task) {
  const recorded = modelName(sample?.model);
  if (recorded) return { model: recorded, unplaced: [] };
  const observed = implementerModels(rows);
  if (observed.length > 1) return { model: UNRECORDED, unplaced: observed };
  const model = observed[0] ?? only(peers.map((peer) => modelName(peer.sample.model))) ?? modelName(task?.model);
  return { model: model ?? UNRECORDED, unplaced: [] };
}

function implementerHarness(sample, rows, peers, task) {
  return text(sample?.harness)
    ?? only(implementationRows(rows).map((row) => text(row.model?.harness)))
    ?? only(peers.map((peer) => text(peer.sample.harness)))
    ?? text(task?.harness);
}

function modelAttempt({ sample, executions, peers, task, undatable = false }) {
  const rows = executions ?? [];
  const { model, unplaced } = implementerModel(sample, rows, peers, task);
  return {
    model,
    harness: implementerHarness(sample, rows, peers, task),
    passed: sample?.passed === true,
    outcome: outcomeKey(sample ?? rows[0]),
    cohort: cohortOf(task),
    cost: attemptCost(sample, executions),
    undatable,
    unplaced: undatable ? [model, ...implementerModels(rows)] : unplaced,
  };
}

function modelAttempts({ samples, executions, linkTask, from, to }) {
  const within = (time) => time >= from && time <= to;
  const executed = Map.groupBy(executions, attemptKey);
  const dated = samples.map((sample) => ({ sample, at: Date.parse(sample.timestamp) }))
    .filter(({ at }) => Number.isFinite(at));
  const latest = new Map(dated.filter(({ at }) => within(at)).map(({ sample }) => [attemptKey(sample), sample]));
  const sampled = new Set(dated.map(({ sample }) => attemptKey(sample)));
  const byJob = Map.groupBy(dated, ({ sample }) => outcomeKey(sample));
  const byRun = Map.groupBy(dated, ({ sample }) => sample.runId);
  const peersOf = (row) => byJob.get(outcomeKey(row)) ?? byRun.get(row.runId) ?? [];
  const attempts = [...latest].map(([key, sample]) =>
    modelAttempt({ sample, executions: executed.get(key), peers: peersOf(sample), task: linkTask(sample) }));
  for (const [key, rows] of executed) {
    if (sampled.has(key)) continue;
    const [row] = rows;
    const peers = peersOf(row);
    const task = linkTask(row);
    const at = peers.length
      ? Math.max(...peers.map((peer) => peer.at))
      : Date.parse(task?.updatedAt ?? task?.createdAt);
    const undatable = !Number.isFinite(at);
    if (undatable || within(at)) attempts.push(modelAttempt({ executions: rows, peers, task, undatable }));
  }
  return attempts;
}

function modelRows(input) {
  const entries = modelAttempts(input);
  const unplacedSpend = new Set(entries.flatMap(({ unplaced }) => unplaced));
  return [...Map.groupBy(entries, ({ model }) => model)].map(([model, group]) => {
    const own = group.filter(({ undatable }) => !undatable);
    const unplaced = unplacedSpend.has(model);
    const harnesses = [...new Set(group.map(({ harness }) => harness).filter(Boolean))];
    const failed = own.filter((attempt) => !attempt.passed);
    return {
      model,
      harness: harnesses.length === 1 ? harnesses[0] : null,
      ...totals(own, unplaced),
      failedUsd: !unplaced && failed.every(({ cost }) => cost !== null)
        ? round4(sum(failed.map(({ cost }) => cost)))
        : null,
      cohorts: Object.fromEntries(["bug", "change"].map((kind) =>
        [kind, totals(own.filter(({ cohort }) => cohort === kind), unplaced)])),
    };
  }).sort((a, b) => b.attempts - a.attempts || a.model.localeCompare(b.model));
}

function interventionSpan(row, observedNow) {
  const start = Date.parse(row.startedAt);
  const recorded = usd(row.durationMs);
  const end = row.endedAt ? Date.parse(row.endedAt) : recorded === null ? NaN : start + recorded;
  const closed = Number.isFinite(end) && end >= start;
  return {
    row, start, closed,
    end: closed ? end : observedNow,
    minutes: closed ? (recorded ?? end - start) / 60_000 : null,
  };
}

function interventionSummary(spans, activeTasks, available) {
  if (!available)
    return {
      status: "unavailable", totalTasks: activeTasks.size, intervenedTasks: null, interventionRate: null,
      closedCount: 0, openCount: 0, totalMinutes: null, p50Minutes: null, recent: [],
    };
  const intervened = new Set(spans.map(({ row }) => row.taskId));
  const totalTasks = new Set([...activeTasks, ...intervened]).size;
  const minutes = spans.filter(({ closed }) => closed).map((span) => span.minutes);
  return {
    status: "measured",
    totalTasks,
    intervenedTasks: intervened.size,
    interventionRate: totalTasks > 0 ? round1((intervened.size * 100) / totalTasks) : null,
    closedCount: minutes.length,
    openCount: spans.length - minutes.length,
    totalMinutes: round1(sum(minutes)),
    p50Minutes: round1(percentiles(minutes).p50),
    recent: [...spans].sort((a, b) => b.start - a.start).slice(0, MAX_RECENT).map(({ row, minutes: duration }) => ({
      id: row.id,
      taskId: row.taskId,
      operator: row.operator,
      startedAt: row.startedAt,
      endedAt: row.endedAt ?? null,
      durationMinutes: round1(duration),
      causeId: row.causeId ?? null,
      reason: row.reason ?? null,
      outcome: row.outcome ?? null,
    })),
  };
}

function cohortWindow({ merged, regressions, windowMs, observedNow, available, from, to }) {
  const isMature = ({ mergedMs }) => observedNow - mergedMs >= windowMs;
  const inRange = (time) => time >= from && time < to;
  const mature = merged.filter((task) =>
    isMature(task) && (inRange(task.mergedMs) || inRange(task.mergedMs + windowMs)));
  const immature = merged.filter((task) => !isMature(task) && task.mergedMs >= from && task.mergedMs <= to);
  const base = { matureTasks: mature.length, immatureTasks: immature.length };
  if (!available || mature.length === 0)
    return { status: available ? "insufficient-maturity" : "unavailable", ...base, regressedTasks: null, rate: null, items: [] };
  const mergedAt = new Map(mature.map(({ id, mergedMs }) => [id, mergedMs]));
  const items = regressions.filter((row) => {
    const delay = Date.parse(row.detectedAt) - mergedAt.get(row.taskId);
    return delay >= 0 && delay <= windowMs;
  });
  const regressedTasks = new Set(items.map(({ taskId }) => taskId)).size;
  return {
    status: "measured", ...base, regressedTasks,
    rate: round1((regressedTasks * 100) / mature.length), items,
  };
}

function trailers(records) {
  return records.flatMap((item) => {
    const sources = [
      { at: item.createdAt, notes: [item.contract] },
      ...(item.history ?? []).map((event) => ({ at: event.at, notes: [event.note, event.noteOriginal] })),
    ];
    return sources.flatMap(({ at, notes }) => {
      const ids = notes.flatMap((note) => [...String(note ?? "").matchAll(invariantLine)].map((match) => match[1]));
      return [...new Set(ids)].filter((id) => stableCause.test(id))
        .map((causeId) => ({ causeId, at: Date.parse(at), source: "trailCount", taskId: item.id, prNumber: prOf(item) }));
    });
  });
}

function causeRows(occurrences) {
  return [...Map.groupBy(occurrences, ({ causeId }) => causeId)].map(([causeId, own]) => {
    const count = (name) => own.filter(({ source }) => source === name).length;
    const unique = (field) => [...new Set(own.map((entry) => entry[field]).filter((value) => value != null))];
    return {
      causeId,
      count: own.length,
      interventions: count("interventions"),
      regressions: count("regressions"),
      trailCount: count("trailCount"),
      taskIds: unique("taskId"),
      prNumbers: unique("prNumber"),
      latestAt: new Date(Math.max(...own.map(({ at }) => at))).toISOString(),
    };
  }).sort((a, b) => b.count - a.count || Date.parse(b.latestAt) - Date.parse(a.latestAt));
}

export function buildEconomics({
  records = [], rows = [], samples = [], executions = [], interventions = [], regressions = [],
  availability, from, to, observedNow,
}) {
  const within = (time) => time >= from && time <= to;
  const linkTask = taskLinks(records);
  const known = new Set(records.map((item) => item.id));
  const activeTasks = new Set(rows.filter((row) => known.has(row.id) && !(Date.parse(row.createdAt) > to)).map((row) => row.id));
  const spans = interventions.map((row) => interventionSpan(row, observedNow))
    .filter(({ start, end }) => start <= to && end >= from);
  const merged = [...new Map(records.map((item) => [item.id, Date.parse(item.landing?.mergedAt)]))]
    .map(([id, mergedMs]) => ({ id, mergedMs }))
    .filter(({ mergedMs }) => Number.isFinite(mergedMs));
  const window = (days) => cohortWindow({
    merged, regressions, observedNow, from, to, windowMs: days * DAY, available: availability.regressions,
  });
  const occurrence = (row, source, at) => {
    const task = linkTask(row);
    return {
      causeId: text(row.causeId), source, at, taskId: row.taskId,
      prNumber: row.prNumber ?? (task ? prOf(task) : null),
    };
  };
  const occurrences = [
    ...spans.filter(({ start }) => within(start)).map(({ row, start }) => occurrence(row, "interventions", start)),
    ...regressions.flatMap((row) => {
      const at = [row.detectedAt, row.mergedAt].map((value) => Date.parse(value)).find(within);
      return at === undefined ? [] : [occurrence(row, "regressions", at)];
    }),
    ...trailers(records).filter(({ at }) => within(at)),
  ].filter(({ causeId }) => causeId !== null);
  return {
    range: { from, to },
    availability,
    models: modelRows({ samples, executions, linkTask, from, to }),
    interventions: interventionSummary(spans, activeTasks, availability.interventions),
    regressions: { window7d: window(7), window30d: window(30) },
    causes: causeRows(occurrences),
  };
}
