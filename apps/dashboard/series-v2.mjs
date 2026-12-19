import { STEPS, bucketLocator, buildBuckets, comparisonRange } from "./buckets.mjs";
import { errorBudget } from "./health.mjs";
import { METRICS_CATALOG, percentiles, round1 } from "./stats.mjs";

const MINUTE = 60_000;
const DAY = 86_400_000;
const MAX_GROUPS = 8;
const STAGES = [
  "created",
  "base-result-recorded",
  "in-progress",
  "checks-passed",
  "review-passed",
  "stopped",
  "merged",
];
const EVENT_KINDS = ["merge", "stop", "ci", "policy"];
const BY_FIELDS = ["model", "kind", "owner"];

const ms = (value) =>
  typeof value === "number" ? value : value ? Date.parse(value) : NaN;
export const minutesBetween = (from, to) => {
  const n = (ms(to) - ms(from)) / MINUTE;
  return Number.isFinite(n) && n >= 0 ? n : null;
};
const taskPr = (x) => x.landing?.prNumber ?? x.prNumber ?? x.pr ?? null;
const list = (value) =>
  value === undefined || value === null || value === ""
    ? []
    : (Array.isArray(value) ? value : String(value).split(","))
        .map((v) => String(v).trim())
        .filter(Boolean);

export function tzLabel(offsetMin) {
  if (offsetMin === 540) return "Asia/Tokyo";
  if (offsetMin === 0) return "UTC";
  const abs = Math.abs(offsetMin);
  const pad = (n) => String(n).padStart(2, "0");
  return "UTC" + (offsetMin < 0 ? "-" : "+") + pad(Math.floor(abs / 60)) + ":" + pad(abs % 60);
}

export function buildMeta({ repo, tz = "Asia/Tokyo", syncedAt = null, warnings = [], limits = {} }) {
  return {
    apiVersion: 2,
    repo,
    tz,
    syncedAt,
    warnings,
    limits,
    steps: Object.keys(STEPS),
    metrics: METRICS_CATALOG,
  };
}

function ciOutcome(run) {
  if (!run) return null;
  if (run.status !== "completed" || !run.conclusion) return "pending";
  if (run.conclusion === "success") return "success";
  return ["failure", "timed_out", "action_required", "startup_failure"].includes(
    run.conclusion,
  )
    ? "failure"
    : null;
}

function latestRuns(runs) {
  const latest = new Map();
  const stamp = (r) => ms(r.updatedAt ?? r.createdAt) || 0;
  for (const run of runs ?? []) {
    const known = latest.get(run.headSha);
    if (!known || stamp(run) > stamp(known)) latest.set(run.headSha, run);
  }
  return latest;
}

const attributes = (item) => ({
  model: item?.model ?? null,
  kind: item?.kind ?? null,
  owner: item?.ownerId ?? null,
});

function mergeEvents(items, prs, latest) {
  const byKey = new Map();
  for (const item of items) {
    const mergedAt = ms(item.landing?.mergedAt);
    if (!Number.isFinite(mergedAt)) continue;
    const number = taskPr(item);
    byKey.set(number != null ? String(number) : "item:" + item.id, {
      item,
      mergedAt,
      prCreatedAt: item.prCreatedAt,
      sha: item.landing?.mergeCommitSha,
    });
  }
  for (const pr of prs ?? []) {
    const mergedAt = ms(pr.mergedAt);
    if (pr.number == null || !Number.isFinite(mergedAt)) continue;
    const known = byKey.get(String(pr.number));
    byKey.set(String(pr.number), {
      item: known?.item,
      mergedAt,
      prCreatedAt: pr.createdAt ?? known?.prCreatedAt,
      sha: pr.mergeCommit?.oid ?? known?.sha,
    });
  }
  return [...byKey].map(([key, { item, mergedAt, prCreatedAt, sha }]) => ({
    t: mergedAt,
    id: item?.id ?? null,
    pr: key.startsWith("item:") ? null : Number(key),
    cycle: item ? minutesBetween(item.createdAt, mergedAt) : null,
    prMinutes: minutesBetween(prCreatedAt, mergedAt),
    ci: ciOutcome(latest?.get(sha)),
    ...attributes(item),
  }));
}

function trialEvents(samples, byId) {
  const first = new Map();
  for (const sample of samples ?? []) {
    if (Number(sample.attempt ?? 0) !== 1) continue;
    const t = ms(sample.timestamp ?? sample.createdAt ?? sample.at);
    if (!Number.isFinite(t)) continue;
    const key = JSON.stringify([
      sample.runId ?? sample.taskId ?? sample.prNumber,
      sample.jobId,
    ]);
    if (!first.has(key) || t < first.get(key).t)
      first.set(key, {
        t,
        ok: sample.passed === true || sample.conclusion === "success",
        ...attributes(byId.get(sample.runId ?? sample.taskId)),
        ...(sample.model ? { model: sample.model } : {}),
      });
  }
  return [...first.values()];
}

export function stoppedAt(item) {
  const stop = ms(item.stop?.at);
  if (Number.isFinite(stop)) return stop;
  if (item.stage !== "stopped") return null;
  const event = (item.history ?? []).findLast((h) => h.to === "stopped" && h.from !== "stopped" && Number.isFinite(ms(h.at)));
  const at = ms(event?.at);
  return Number.isFinite(at) ? at : null;
}

function itemEvents(items) {
  const reworks = [];
  const stops = [];
  for (const item of items) {
    for (const event of item.history ?? []) {
      const t = ms(event.at);
      if (event.cause === "verdict" && event.to === "in-progress" && Number.isFinite(t))
        reworks.push({ t, id: item.id, ...attributes(item) });
    }
    const t = stoppedAt(item);
    if (t !== null) stops.push({ t, id: item.id, ...attributes(item) });
  }
  return { reworks, stops };
}

const VALUES = (source, acc, field, q, unit = "minutes") => ({
  source,
  acc,
  unit,
  agg: "values",
  pick: (e) => e[field],
  q,
});
const MEASURES = {
  throughput: { source: "merge", acc: "throughput", unit: "count", agg: "count" },
  "cycle.p50": VALUES("merge", "cycle", "cycle", "p50"),
  "cycle.p75": VALUES("merge", "cycle", "cycle", "p75"),
  "cycle.p90": VALUES("merge", "cycle", "cycle", "p90"),
  "cycle.p95": VALUES("merge", "cycle", "cycle", "p95"),
  "cycle.p99": VALUES("merge", "cycle", "cycle", "p99"),
  "pr.p50": VALUES("merge", "pr", "prMinutes", "p50"),
  "pr.p95": VALUES("merge", "pr", "prMinutes", "p95"),
  firstPass: {
    source: "trial",
    acc: "firstPass",
    unit: "percent",
    agg: "rate",
    pick: (e) => e.ok,
  },
  "ci.successRate": {
    source: "merge",
    acc: "ci.successRate",
    unit: "percent",
    agg: "rate",
    pick: (e) => (e.ci === "success" ? true : e.ci === "failure" ? false : null),
  },
  "ci.failed": {
    source: "merge",
    acc: "ci.failed",
    unit: "count",
    agg: "count",
    pick: (e) => e.ci === "failure",
  },
  rework: { source: "rework", acc: "rework", unit: "count", agg: "count" },
  stops: { source: "stop", acc: "stops", unit: "count", agg: "count" },
};

const newCell = (agg) =>
  agg === "values" ? { vals: [] } : agg === "rate" ? { ok: 0, total: 0 } : { n: 0 };
function addTo(cell, spec, event) {
  const picked = spec.pick ? spec.pick(event) : true;
  if (spec.agg === "values") {
    if (picked !== null && picked !== undefined) cell.vals.push(picked);
  } else if (spec.agg === "rate") {
    if (picked === null || picked === undefined) return;
    cell.total++;
    if (picked) cell.ok++;
  } else if (picked) cell.n++;
}
function mergeCells(spec, cells) {
  const out = newCell(spec.agg);
  for (const cell of cells) {
    if (!cell) continue;
    if (spec.agg === "values") for (const v of cell.vals) out.vals.push(v);
    else if (spec.agg === "rate") {
      out.ok += cell.ok;
      out.total += cell.total;
    } else out.n += cell.n;
  }
  return out;
}
function finish(spec, cell) {
  if (spec.agg === "values") {
    const stats = percentiles(cell.vals);
    return { value: round1(stats[spec.q]), n: stats.count };
  }
  if (spec.agg === "rate")
    return {
      value: cell.total ? round1((cell.ok * 100) / cell.total) : null,
      n: cell.total,
    };
  return { value: cell.n, n: cell.n };
}

function parseTransform(transform) {
  if (!transform || transform === "none") return null;
  const match = /^rolling:(\d+)([mhdw])$/.exec(transform);
  if (!match) throw new RangeError("Unsupported transform: " + transform);
  const unit = { m: MINUTE, h: 60 * MINUTE, d: DAY, w: 7 * DAY }[match[2]];
  return Number(match[1]) * unit;
}

function aggregate({ sources, buckets, stepMs, specs, by, rollingMs }) {
  const locate = bucketLocator(buckets, stepMs);
  const accs = new Map();
  for (const [, spec] of specs)
    if (!accs.has(spec.acc)) accs.set(spec.acc, { spec, groups: new Map() });
  for (const [source, events] of Object.entries(sources)) {
    const mine = [...accs.values()].filter((a) => a.spec.source === source);
    if (!mine.length) continue;
    for (const event of events) {
      const index = locate(event.t);
      if (index < 0) continue;
      const group = by ? (event[by] ?? "unknown") : null;
      for (const acc of mine) {
        let cells = acc.groups.get(group);
        if (!cells) {
          cells = Array.from({ length: buckets.length }, () => null);
          acc.groups.set(group, cells);
        }
        cells[index] ??= newCell(acc.spec.agg);
        addTo(cells[index], acc.spec, event);
      }
    }
  }
  const window = rollingMs ? Math.max(1, Math.round(rollingMs / stepMs)) : 1;
  const series = [];
  for (const [measure, spec] of specs) {
    const { groups } = accs.get(spec.acc);
    const sizes = (cells) =>
      cells.reduce(
        (sum, cell) => sum + (cell ? (cell.vals?.length ?? cell.total ?? cell.n) : 0),
        0,
      );
    let ranked = [...groups].sort((a, b) => sizes(b[1]) - sizes(a[1]));
    if (by && ranked.length > MAX_GROUPS) {
      const rest = ranked.slice(MAX_GROUPS - 1);
      const folded = buckets.map((_, i) => mergeCells(spec, rest.map(([, c]) => c[i])));
      ranked = [...ranked.slice(0, MAX_GROUPS - 1), ["other", folded]];
    }
    if (!ranked.length) ranked = [[null, []]];
    for (const [group, cells] of ranked) {
      const values = [];
      const n = [];
      for (let i = 0; i < buckets.length; i++) {
        const span = cells.slice(Math.max(0, i - window + 1), i + 1);
        const { value, n: count } = finish(
          spec,
          window > 1 ? mergeCells(spec, span) : (cells[i] ?? newCell(spec.agg)),
        );
        values.push(value);
        n.push(count);
      }
      series.push({ measure, by: group, unit: spec.unit, values, n });
    }
  }
  return series;
}

export function seriesSources(items, samples, prs, runs, index) {
  const byId = index?.recordById ?? new Map(items.map((item) => [item.id, item]));
  const latest = index ? index.latestRunBySha : latestRuns(runs);
  const { reworks, stops } = itemEvents(items);
  return {
    merge: mergeEvents(items, prs, latest),
    trial: trialEvents(samples, byId),
    rework: reworks,
    stop: stops,
  };
}

export function buildSeries({
  items = [],
  samples = [],
  prs = null,
  runs = null,
  sources = seriesSources(items, samples, prs, runs),
  from,
  to,
  step = "auto",
  tzOffsetMs,
  measures = ["throughput"],
  by = null,
  compare = "none",
  transform = null,
}) {
  const names = list(measures);
  if (!names.length) throw new RangeError("No measures requested");
  const specs = names.map((name) => {
    const spec = MEASURES[name];
    if (!spec) throw new RangeError("Unsupported measure: " + name);
    return [name, spec];
  });
  if (by && !BY_FIELDS.includes(by)) throw new RangeError("Unsupported by: " + by);
  const rollingMs = parseTransform(transform);
  const grid = buildBuckets(from, to, step, tzOffsetMs);
  const other = comparisonRange(from, to, compare);
  const common = { sources, stepMs: grid.stepMs, specs, by: by || null, rollingMs };
  const result = {
    range: { from, to },
    stepMs: grid.stepMs,
    buckets: grid.buckets,
    partialFrom: grid.partialFrom,
    series: aggregate({ ...common, buckets: grid.buckets }),
    compare: null,
  };
  if (other) {
    const shift = from - other.from;
    const buckets = grid.buckets.map((b) => ({
      start: b.start - shift,
      end: b.end - shift,
      partial: b.partial,
    }));
    result.compare = {
      mode: compare,
      range: other,
      shiftMs: shift,
      buckets,
      series: aggregate({ ...common, buckets }),
    };
  }
  return result;
}

export function stageSpans({ createdAt, history = [], mergedAt, stoppedAt: stopped, stage }) {
  const events = [{ at: ms(createdAt), to: "created" }];
  for (const event of history)
    if (STAGES.includes(event.to)) events.push({ at: ms(event.at), to: event.to });
  const valid = events.filter((e) => Number.isFinite(e.at)).sort((a, b) => a.at - b.at);
  const merged = ms(mergedAt);
  const stop = ms(stopped);
  const last = () => valid.at(-1)?.to;
  if (Number.isFinite(stop) && stage === "stopped" && last() !== "stopped")
    valid.push({ at: stop, to: "stopped" });
  if (Number.isFinite(merged) && last() !== "merged")
    valid.push({ at: merged, to: "merged" });
  const spans = [];
  for (const event of valid) {
    const open = spans.at(-1);
    if (open && open.stage === event.to) continue;
    if (open) open.to = event.at;
    spans.push({ stage: event.to, from: event.at, to: null });
  }
  return spans;
}

const itemLifecycle = (item) => ({
  createdAt: item.createdAt,
  history: item.history,
  mergedAt: item.landing?.mergedAt,
  stoppedAt: stoppedAt(item),
  stage: item.stage,
});

export function flowItems(items) {
  return items.map((item) => {
    const lifecycle = itemLifecycle(item);
    const mergedAt = ms(lifecycle.mergedAt);
    return {
      created: ms(lifecycle.createdAt),
      mergedAt,
      departed: Number.isFinite(mergedAt) ? mergedAt : lifecycle.stoppedAt,
      spans: stageSpans(lifecycle),
    };
  });
}

export function buildFlow({ items = [], lifecycles = flowItems(items), from, to, step = "auto", tzOffsetMs }) {
  const grid = buildBuckets(from, to, step, tzOffsetMs);
  const locate = bucketLocator(grid.buckets, grid.stepMs);
  const size = grid.buckets.length;
  const arrivals = new Array(size).fill(0);
  const departures = new Array(size).fill(0);
  const merged = new Array(size).fill(0);
  const dwells = new Map();
  let base = 0;
  for (const { created, mergedAt, departed, spans } of lifecycles) {
    if (!Number.isFinite(created)) continue;
    if (created < from) base++;
    else if (created < to) arrivals[locate(created)]++;
    if (departed !== null && departed >= created) {
      if (departed < from) base--;
      else if (departed < to) {
        const index = locate(departed);
        departures[index]++;
        if (Number.isFinite(mergedAt)) merged[index]++;
      }
    }
    for (const span of spans) {
      if (span.to === null || span.to < from || span.to >= to) continue;
      const minutes = (span.to - span.from) / MINUTE;
      if (!dwells.has(span.stage)) dwells.set(span.stage, []);
      dwells.get(span.stage).push(minutes);
    }
  }
  let running = base;
  const wip = arrivals.map((arrived, i) => (running += arrived - departures[i]));
  const dwell = {};
  for (const stage of STAGES) {
    if (!dwells.has(stage)) continue;
    const { count, p50, p90 } = percentiles(dwells.get(stage));
    dwell[stage] = { p50: round1(p50), p90: round1(p90), count };
  }
  return {
    range: { from, to },
    stepMs: grid.stepMs,
    buckets: grid.buckets,
    partialFrom: grid.partialFrom,
    wip,
    arrivals,
    departures,
    merged,
    dwell,
  };
}

const MINUTE_EDGES = [0, 1, 2, 5, 10, 15, 30, 45, 60, 90, 120, 180, 240, 360, 480, 720, 1440, 2880, 5760, 10080, 20160, 43200];
const COUNT_EDGES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const DISTRIBUTIONS = {
  cycle: { edges: MINUTE_EDGES, pick: (row) => row.minutes },
  pr: { edges: MINUTE_EDGES, pick: (row) => row.prMinutes },
  rework: { edges: COUNT_EDGES, pick: (row) => row.failures },
};

function histogram(edges, values) {
  const counts = new Array(edges.length - 1).fill(0);
  let overflow = 0;
  for (const value of values) {
    if (value >= edges.at(-1)) {
      overflow++;
      continue;
    }
    let index = counts.length - 1;
    while (index > 0 && value < edges[index]) index--;
    counts[index]++;
  }
  return { counts, overflow, quantiles: percentiles(values) };
}

export function buildDistribution({ rows = [], measure = "cycle", from, to, by = null }) {
  const spec = DISTRIBUTIONS[measure];
  if (!spec) throw new RangeError("Unsupported distribution: " + measure);
  if (by && !BY_FIELDS.includes(by)) throw new RangeError("Unsupported by: " + by);
  const valid = (v) => Number.isFinite(v) && v >= 0;
  const inRange = rows.filter((row) => {
    const at = ms(row.mergedAt);
    return at >= from && at < to && valid(spec.pick(row));
  });
  const result = {
    range: { from, to },
    measure,
    edges: spec.edges,
    ...histogram(spec.edges, inRange.map(spec.pick)),
    n: inRange.length,
    groups: null,
  };
  if (by) {
    const groups = new Map();
    for (const row of inRange) {
      const key = row[by] ?? "unknown";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(spec.pick(row));
    }
    result.groups = [...groups]
      .sort((a, b) => b[1].length - a[1].length)
      .map(([group, values]) => ({
        by: group,
        n: values.length,
        ...histogram(spec.edges, values),
      }));
  }
  return result;
}

function policyChanges(items) {
  const gates = items
    .filter((item) => item.gate?.policyHash && Number.isFinite(ms(item.gate.ranAt)))
    .map((item) => ({ at: ms(item.gate.ranAt), hash: item.gate.policyHash, id: item.id }))
    .sort((a, b) => a.at - b.at);
  const changes = [];
  let previous = null;
  for (const gate of gates) {
    if (previous && previous !== gate.hash)
      changes.push({ kind: "policy", at: gate.at, id: gate.id, from: previous.slice(0, 12), to: gate.hash.slice(0, 12) });
    previous = gate.hash;
  }
  return changes;
}

export function buildEvents({ rows = [], items = [], from, to, kinds = EVENT_KINDS }) {
  const wanted = list(kinds);
  for (const kind of wanted)
    if (!EVENT_KINDS.includes(kind)) throw new RangeError("Unsupported event kind: " + kind);
  const within = (at) => at >= from && at < to;
  const events = [];
  for (const row of rows) {
    const at = ms(row.mergedAt);
    if (!within(at)) continue;
    if (wanted.includes("merge"))
      events.push({ kind: "merge", at, id: row.id, pr: row.pr, minutes: row.minutes });
    if (wanted.includes("ci") && row.ci === "failure")
      events.push({ kind: "ci", at, id: row.id, pr: row.pr });
  }
  if (wanted.includes("stop"))
    for (const item of items) {
      const at = stoppedAt(item);
      if (at !== null && within(at))
        events.push({ kind: "stop", at, id: item.id, reason: item.stop?.reason ?? null });
    }
  if (wanted.includes("policy"))
    for (const change of policyChanges(items)) if (within(change.at)) events.push(change);
  return { range: { from, to }, events: events.sort((a, b) => a.at - b.at) };
}

export function enrichRows(rows, items, byId = new Map(items.map((item) => [item.id, item]))) {
  return rows.map((row) => {
    const item = byId.get(row.id);
    return {
      ...row,
      kind: item?.kind ?? null,
      activeRun: item?.activeRun ?? null,
    };
  });
}

const epoch = (value) => {
  const at = ms(value);
  return Number.isFinite(at) ? at : null;
};
function lightRow(row) {
  return {
    id: row.id,
    title: row.title,
    titleJa: row.titleJa ?? null,
    stage: row.stage,
    pr: row.pr ?? null,
    minutes: row.minutes ?? null,
    prMinutes: row.prMinutes ?? null,
    failures: row.failures ?? 0,
    ci: row.ci ?? null,
    model: row.model ?? null,
    owner: row.owner ?? null,
    kind: row.kind ?? null,
    active: Boolean(row.active),
    activeRun: row.activeRun
      ? { kind: row.activeRun.kind ?? null, startedAt: epoch(row.activeRun.startedAt) }
      : null,
    gateLabels: row.gateLabels ?? [],
    parentPr: row.parentPr ?? null,
    at: epoch(row.at),
    createdAt: epoch(row.createdAt),
    mergedAt: epoch(row.mergedAt),
    ...(typeof row.inWindow === "boolean" && { inWindow: row.inWindow }),
    stageMinutes: row.stageMinutes ?? null,
    totalMinutes: row.totalMinutes ?? null,
  };
}

const TASK_SORTS = ["at", "createdAt", "mergedAt", "minutes", "prMinutes", "failures", "stageMinutes", "totalMinutes", "id"];
const ATTEMPT_SORTS = ["at", "attempt", "id"];

function parseSort(sort, allowed) {
  const [key = "at", direction = "desc"] = String(sort ?? "at:desc").split(":");
  if (!allowed.includes(key) || !["asc", "desc"].includes(direction))
    throw new RangeError("Unsupported sort: " + sort);
  return { key, sign: direction === "asc" ? 1 : -1 };
}

function ordered(rows, { key, sign }) {
  const present = (row) => row[key] !== null && row[key] !== undefined;
  const compare = (a, b) =>
    typeof a[key] === "string" ? a[key].localeCompare(b[key]) : a[key] - b[key];
  return [...rows].sort((a, b) =>
    present(a) && present(b)
      ? sign * compare(a, b)
      : Number(present(b)) - Number(present(a)),
  );
}

export function buildTasksList({
  rows = [],
  attempts = [],
  target = "tasks",
  filters = {},
  sort,
  limit = 100,
  cursor,
}) {
  if (!["tasks", "attempts"].includes(target))
    throw new RangeError("Unsupported target: " + target);
  const size = Number(limit);
  if (!Number.isSafeInteger(size) || size < 1 || size > 500)
    throw new RangeError("Invalid limit");
  const text = cursor === undefined || cursor === null || cursor === "" ? "0" : String(cursor);
  if (!/^\d{1,9}$/.test(text)) throw new RangeError("Invalid cursor");
  const offset = Number(text);
  const choose = (name) => new Set(list(filters[name]));
  const matches = (set, value) => !set.size || set.has(String(value ?? "unknown"));
  const q = String(filters.q ?? "").trim().toLowerCase();
  let source;
  if (target === "tasks") {
    const stage = choose("stage"), ci = choose("ci"), model = choose("model"), kind = choose("kind"), owner = choose("owner");
    const stale = filters.staleMinutes === undefined ? null : Number(filters.staleMinutes);
    source = rows.map(lightRow).filter(
      (row) =>
        matches(stage, row.stage) &&
        matches(ci, row.ci) &&
        matches(model, row.model) &&
        matches(kind, row.kind) &&
        matches(owner, row.owner) &&
        (filters.active === undefined || row.active === (String(filters.active) === "true")) &&
        (filters.failed === undefined || (row.failures > 0) === (String(filters.failed) === "true")) &&
        (stale === null || (row.active && row.stageMinutes !== null && row.stageMinutes >= stale)) &&
        (!q || (row.id + " " + row.title + " " + (row.titleJa ?? "")).toLowerCase().includes(q)),
    );
  } else {
    const model = choose("model");
    source = attempts
      .map((a) => ({ ...a, at: epoch(a.at) }))
      .filter(
        (a) =>
          matches(model, a.model) &&
          (filters.passed === undefined || a.passed === (String(filters.passed) === "true")) &&
          (!q || String(a.id).toLowerCase().includes(q)),
      );
  }
  const sorted = ordered(source, parseSort(sort, target === "tasks" ? TASK_SORTS : ATTEMPT_SORTS));
  return {
    target,
    total: sorted.length,
    items: sorted.slice(offset, offset + size),
    nextCursor: offset + size < sorted.length ? String(offset + size) : null,
  };
}

export function buildTaskDetail({ row, verdicts = null }) {
  if (!row) return null;
  const spans = stageSpans({
    createdAt: row.createdAt,
    history: row.history,
    mergedAt: row.mergedAt,
    stoppedAt: stoppedAt(row),
    stage: row.stage,
  });
  const stageDurations = spans
    .filter((span) => span.stage !== "merged")
    .map((span) => ({
      stage: span.stage,
      from: span.from,
      to: span.to,
      minutes:
        span.to === null
          ? row.active
            ? (row.stageMinutes ?? null)
            : null
          : (span.to - span.from) / MINUTE,
    }));
  const matching = (Array.isArray(verdicts) ? verdicts : [])
    .filter((v) => v.prRef === "work:" + row.id || (row.pr != null && String(v.prRef) === String(row.pr)))
    .sort((a, b) => (ms(a.recordedAt) || 0) - (ms(b.recordedAt) || 0));
  const summary = ({ decision, verifierId, summary: text, gateSummary, recordedAt, headSha, policyHash }) => ({
    decision,
    verifierId,
    summary: text,
    gateSummary,
    recordedAt: epoch(recordedAt),
    headSha,
    policyHash,
  });
  return {
    ...lightRow(row),
    description: row.description ?? null,
    descriptionJa: row.descriptionJa ?? null,
    lastGate: row.lastGate ?? null,
    gateReasons: row.gateReasons ?? [],
    stop: row.stop ?? null,
    history: (row.history ?? []).map((event) => ({ ...event, at: epoch(event.at) })),
    stageDurations,
    verdict: matching.length ? summary(matching.at(-1)) : null,
    verdicts: matching.slice(-10).map(summary),
  };
}

export function buildLive({ rows = [], staleMinutes = 1440, now = null }) {
  const active = rows.filter((row) => row.active);
  const stages = new Map();
  for (const row of active) {
    const entry = stages.get(row.stage) ?? { stage: row.stage, count: 0, oldestMinutes: null, oldestId: null, stale: 0 };
    entry.count++;
    const age = Number.isFinite(row.stageMinutes) ? row.stageMinutes : null;
    if (age !== null) {
      if (entry.oldestMinutes === null || age > entry.oldestMinutes) {
        entry.oldestMinutes = age;
        entry.oldestId = row.id;
      }
      if (age >= staleMinutes) entry.stale++;
    }
    stages.set(row.stage, entry);
  }
  const reasons = active
    .flatMap((row) => {
      const age = Number.isFinite(row.stageMinutes) ? row.stageMinutes : null;
      const reason = age !== null && age >= staleMinutes ? "stale" : row.currentGate ? "gate" : null;
      return reason ? [{ id: row.id, title: row.title, stage: row.stage, stageMinutes: age, reason }] : [];
    })
    .sort((a, b) => (b.stageMinutes ?? -1) - (a.stageMinutes ?? -1));
  const order = (stage) => STAGES.indexOf(stage);
  return {
    at: now,
    active: active.length,
    activeRun: active.filter((row) => row.activeRun).length,
    stale: [...stages.values()].reduce((sum, e) => sum + e.stale, 0),
    unmeasured: active.filter((row) => !Number.isFinite(row.stageMinutes)).length,
    staleMinutes,
    stages: [...stages.values()].sort((a, b) => order(a.stage) - order(b.stage)),
    attention: {
      stale: reasons.filter((r) => r.reason === "stale").length,
      gateFailing: reasons.filter((r) => r.reason === "gate").length,
      items: reasons.slice(0, 5),
    },
  };
}

export function buildSlo({ rows = [], ci = null, windowDays = 7, target = 99, now }) {
  if (!Number.isSafeInteger(windowDays) || windowDays < 1 || windowDays > 90)
    throw new RangeError("Invalid windowDays");
  if (!(target > 0 && target <= 100)) throw new RangeError("Invalid target");
  const from = now - windowDays * DAY;
  const merged = rows.filter((row) => {
    const at = ms(row.mergedAt);
    return at >= from && at < now;
  });
  const count = (status) => merged.filter((row) => row.ci === status).length;
  const success = ci?.success ?? count("success");
  const failed = ci?.failed ?? count("failure");
  const completed = success + failed;
  const budget = errorBudget({ completed, failed }, target);
  const allowedRate = (100 - target) / 100;
  return {
    target,
    windowDays,
    range: { from, to: now },
    merged: merged.length,
    pending: ci?.pending ?? count("pending"),
    completed,
    failed,
    successRate: completed ? round1((success * 100) / completed) : null,
    allowed: budget?.allowed ?? null,
    remaining: budget?.remaining ?? null,
    burnRate: completed && allowedRate > 0 ? Number((failed / completed / allowedRate).toFixed(2)) : null,
  };
}

export { EVENT_KINDS };
