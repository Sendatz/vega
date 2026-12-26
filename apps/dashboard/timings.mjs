import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { buildBuckets, bucketLocator } from "./buckets.mjs";
import { evidenceStamp } from "./live-events.mjs";
import { percentiles } from "./stats.mjs";

const stacks = ["node-ts", "nextjs", "nestjs", "vue", "flutter", "mcp", "infra", "generic"];
const logLabels = { test: "テスト", gate: "ゲート" };
const readBatchSize = 32;
const localStatuses = new Set(["pass", "fail", "error"]);
const duration = (value) => Number.isFinite(value) && value >= 0;
const time = (value) => typeof value === "string" ? Date.parse(value) : NaN;
const unescape = (value) => value.replace(/\\([\\trn])/g, (_, code) =>
  ({ "\\": "\\", t: "\t", r: "\r", n: "\n" })[code]);

function testRow(line) {
  const { timestamp, mode, status, durationMs, worktreeId } = JSON.parse(line) ?? {};
  if (typeof timestamp !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(timestamp)) return;
  const at = time(timestamp);
  if (Number.isFinite(at) && typeof mode === "string" && localStatuses.has(status) &&
      duration(durationMs) && typeof worktreeId === "string" && /^[a-f0-9]{12}$/.test(worktreeId))
    return { kind: "test", at, durationMs, status, mode };
}

function gateRow(line, stack, path) {
  const fields = line.split("\t").map(unescape);
  const [timestamp, actualStack, actualPath, , status, rawDuration] = fields;
  if (fields.length !== 6 || actualStack !== stack) return;
  if (actualPath !== path) return null;
  const at = time(timestamp);
  const durationMs = Number(rawDuration);
  if (Number.isFinite(at) && rawDuration.trim() && duration(durationMs) && localStatuses.has(status))
    return { kind: "gate", at, durationMs, status };
}

async function readRows(path, parse, kind) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return { samples: [], unreadable: true, warning: `${logLabels[kind]}の計測ログを読み込めませんでした。` };
  }
  const samples = [];
  let invalid = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const sample = parse(line);
      if (sample) samples.push(sample);
      else if (sample === undefined) invalid = true;
    } catch {
      invalid = true;
    }
  }
  return { samples, warning: invalid ? `一部の${logLabels[kind]}計測記録の形式が不正です。` : undefined };
}

export function createTimingReader(cacheRoot, checkout, workPath, testPath) {
  let bindings;
  const files = new Map();
  let readFailureRevision = 0;

  async function paths() {
    const stamp = await evidenceStamp(workPath);
    if (bindings?.stamp !== stamp) {
      const pending = (async () => {
        const roots = new Map([[checkout, undefined]]);
        const items = await readFile(workPath, "utf8").then((text) => JSON.parse(text)?.items).catch(() => null);
        for (const item of Array.isArray(items) ? items : []) {
          const path = item?.binding?.worktreeRoot;
          if (typeof path !== "string" || !isAbsolute(path)) continue;
          const normalized = resolve(path);
          if (!roots.has(normalized)) roots.set(normalized, typeof item.id === "string" ? item.id : undefined);
        }
        const candidates = [{ path: testPath, kind: "test", parse: testRow }];
        for (const [path, taskId] of roots) {
          const id = createHash("sha256").update(path).digest("hex").slice(0, 12);
          for (const stack of stacks) {
            candidates.push({
              path: join(cacheRoot, "worktrees", stack, id, "evidence", "gate-log.tsv"),
              kind: "gate", taskId, parse: (line) => gateRow(line, stack, path),
            });
          }
        }
        return candidates;
      })();
      bindings = { stamp, pending };
    }
    return { stamp, candidates: await bindings.pending };
  }

  return async () => {
    const { stamp, candidates } = await paths();
    const stamps = await Promise.all(candidates.map(({ path }) => evidenceStamp(path)));
    const signature = createHash("sha256").update(JSON.stringify([stamp, stamps])).digest("hex");
    return {
      stamp: signature + "|" + readFailureRevision,
      async load() {
        const available = new Set();
        const warnings = new Set();
        const samples = [];
        const readCandidate = async ({ path, kind, parse, taskId }, index) => {
          const stamp = stamps[index];
          if (stamp === "-") return [];
          available.add(kind);
          let entry = files.get(path);
          if (entry?.stamp !== stamp) {
            entry = { stamp, pending: readRows(path, parse, kind) };
            files.set(path, entry);
          }
          const { samples, warning, unreadable } = await entry.pending;
          if (unreadable && files.get(path) === entry) {
            files.delete(path);
            readFailureRevision++;
          }
          if (warning) warnings.add(warning);
          return taskId ? samples.map((sample) => ({ ...sample, taskId })) : samples;
        };
        for (let start = 0; start < candidates.length; start += readBatchSize) {
          const groups = await Promise.all(candidates.slice(start, start + readBatchSize)
            .map((candidate, index) => readCandidate(candidate, start + index)));
          for (const group of groups) for (const sample of group) samples.push(sample);
        }
        const present = new Set(candidates.filter((_, index) => stamps[index] !== "-").map(({ path }) => path));
        for (const path of files.keys()) if (!present.has(path)) files.delete(path);
        for (const kind of ["test", "gate"]) {
          if (!available.has(kind)) warnings.add(`${logLabels[kind]}の計測ログがありません。`);
        }
        return { samples, warnings: [...warnings].sort() };
      },
    };
  };
}

const conclusions = new Map([
  ["success", "pass"], ["failure", "fail"], ["timed_out", "fail"],
  ["startup_failure", "error"], ["cancelled", "cancelled"],
]);

function latestAttempts(runs) {
  const latest = new Map();
  for (const run of runs ?? []) {
    const key = Number.isSafeInteger(run.databaseId) ? run.databaseId :
      JSON.stringify([run.headSha, run.createdAt, run.startedAt, run.updatedAt]);
    const previous = latest.get(key);
    if (!previous || (run.attempt ?? 0) > (previous.attempt ?? 0) ||
        ((run.attempt ?? 0) === (previous.attempt ?? 0) && run.updatedAt > previous.updatedAt))
      latest.set(key, run);
  }
  return latest;
}

export function ciTimings(runs) {
  const samples = [];
  for (const [key, run] of latestAttempts(runs)) {
    if (run.status !== "completed") continue;
    const at = time(run.updatedAt);
    const start = time(run.startedAt);
    const durationMs = at - start;
    if (!duration(durationMs)) continue;
    const waitMs = start - time(run.createdAt);
    samples.push({
      kind: "ci", at, durationMs, status: conclusions.get(run.conclusion) ?? "other",
      ...(typeof key === "number" ? { runId: key } : {}),
      ...(run.attempt === 1 && duration(waitMs) ? { waitMs } : {}),
    });
  }
  return samples;
}

const runnerLabels = {
  macos: /^macos-(?:latest|[0-9]+(?:\.[0-9]+)?(?:-[a-z0-9]+)*)$/i,
  ubuntu: /^ubuntu-(?:latest|[0-9]+(?:\.[0-9]+)?(?:-[a-z0-9]+)*)$/i,
  windows: /^windows-(?:latest|[0-9]+(?:\.[0-9]+)?(?:-[a-z0-9]+)*)$/i,
};
const runners = Object.keys(runnerLabels);
const checkJobName = new RegExp(`^check(?: \\((?:${runners.join("|")})-[^()]+\\))?$`);
const perRunner = () => Object.fromEntries(runners.map((os) => [os, 0]));
const jobFields = { "": "durationMs", Wait: "waitMs", Check: "checkMs" };
const jobMetrics = runners.flatMap((os) => Object.entries(jobFields).map(([suffix, field]) => ({
  key: os + suffix, os, field,
})));
const positiveId = (value) => Number.isSafeInteger(value) && value > 0;
const batchSize = 4;
const automaticPaceMs = 4000;
let lastAutomaticStart = -Infinity;
const jobTime = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) ? time(value) : NaN;

function jobMeasurements(payload, runId) {
  const { total_count: total, jobs } = payload ?? {};
  if (!Array.isArray(jobs) || !Number.isSafeInteger(total) || total < jobs.length) throw new Error();
  const samples = [];
  const seen = new Set();
  let partial = total !== jobs.length;
  for (const job of jobs) {
    const { id, name, status, conclusion, labels, created_at, started_at, completed_at, runner_id, runner_name, steps } = job ?? {};
    if (typeof name !== "string" || !checkJobName.test(name) || conclusion === "skipped") continue;
    const kinds = runners.filter((os) => Array.isArray(labels) && labels.some((label) =>
      typeof label === "string" && runnerLabels[os].test(label)));
    if (kinds.length === 0) continue;
    if (kinds.length !== 1 || status !== "completed" || typeof conclusion !== "string" || !positiveId(id)) {
      partial = true;
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    const created = jobTime(created_at);
    const started = jobTime(started_at);
    const completed = jobTime(completed_at);
    const executedSteps = Array.isArray(steps) ? steps.filter((step) =>
      step?.conclusion !== "skipped" && Number.isFinite(jobTime(step?.started_at))) : [];
    const executionEvidence = positiveId(runner_id) ||
      (typeof runner_name === "string" && runner_name.trim() !== "") || executedSteps.length > 0;
    const preStartCancelled = conclusion === "cancelled" && !executionEvidence &&
      (runner_id === 0 || runner_name === "") && Array.isArray(steps);
    const elapsed = completed - started;
    const durationMs = executionEvidence && duration(elapsed) ? elapsed : null;
    const wait = preStartCancelled ? completed - created : started - created;
    const waitMs = (preStartCancelled || durationMs !== null) && duration(wait) ? wait : null;
    const check = executedSteps.find((step) => step.name === "Run npm run check");
    const checkStart = jobTime(check?.started_at);
    const checkEnd = jobTime(check?.completed_at);
    const checkMs = checkStart >= started && checkEnd <= completed && duration(checkEnd - checkStart)
      ? checkEnd - checkStart : null;
    if (waitMs === null || (!preStartCancelled && durationMs === null)) partial = true;
    samples.push({ kind: kinds[0], jobId: id, runId, durationMs, waitMs, checkMs,
      checkStatus: conclusions.get(check?.conclusion) ?? "other",
      status: preStartCancelled ? "preStartCancelled" : conclusions.get(conclusion) ?? "other" });
  }
  return { samples, partial };
}

export function createJobTimingReader(fetchJobs, store) {
  const cache = new Map();
  const tokens = new Set();
  let hydration;
  let inFlight;
  let cacheUnavailable = false;
  let unsaved = new Map();

  async function hydrate() {
    try {
      for (const [key, entry] of await store?.load() ?? []) cache.set(key, entry);
    } catch {
      cacheUnavailable = true;
    }
  }

  async function persist() {
    if (unsaved.size === 0) return;
    try {
      cacheUnavailable = !await store.save(unsaved);
      if (!cacheUnavailable) unsaved = new Map();
    } catch {
      cacheUnavailable = true;
    }
  }

  async function collect(attempts) {
    await Promise.all(attempts.map(async ({ id, attempt, key }) => {
      let entry;
      try {
        entry = jobMeasurements(await fetchJobs(id, attempt), id);
        if (store) unsaved.set(key, entry);
      } catch {
        entry = { retryAt: Date.now() + 30_000 };
      }
      cache.delete(key);
      cache.set(key, entry);
      if (cache.size > 5000) {
        const oldest = cache.keys().next().value;
        cache.delete(oldest);
        unsaved.delete(oldest);
      }
    }));
    await persist();
  }

  return async (fetched, { from, to }, batch) => {
    const cohort = [...latestAttempts(fetched.runs).values()]
      .filter((run) => run.status === "completed" && time(run.updatedAt) >= from && time(run.updatedAt) < to)
      .sort((a, b) => time(b.updatedAt) - time(a.updatedAt));
    const attempts = cohort.filter((run) => positiveId(run.databaseId) && positiveId(run.attempt))
      .map(({ databaseId: id, attempt, updatedAt }) => ({ id, attempt, at: time(updatedAt), key: id + "/" + attempt }));
    const eligible = () => attempts.filter(({ key }) => !cache.has(key) || cache.get(key).retryAt <= Date.now());
    await (hydration ??= hydrate());
    let deferred = false;
    if (batch && !tokens.has(batch)) {
      const work = eligible().sort((a, b) => Number(cache.has(a.key)) - Number(cache.has(b.key)));
      const automatic = batch.startsWith("auto-") && work.length > 0;
      const elapsed = Date.now() - lastAutomaticStart;
      deferred = Boolean(inFlight) || (automatic && elapsed >= 0 && elapsed < automaticPaceMs);
      if (!deferred) {
        tokens.add(batch);
        if (tokens.size > 512) tokens.delete(tokens.values().next().value);
        if (automatic) lastAutomaticStart = Date.now();
        if (work.length > 0)
          inFlight = collect(work.slice(0, batchSize)).finally(() => { inFlight = undefined; });
      }
    }
    if (inFlight) await inFlight;
    const coverage = {
      total: cohort.length, fetched: 0, pending: 0, failed: cohort.length - attempts.length, partial: 0,
      missing: perRunner(),
      source: !Array.isArray(fetched.runs) ? "unavailable" : fetched.truncatedFeeds?.runs ? "limited" : "available",
      missingByMetric: Object.fromEntries(jobMetrics.filter(({ key, os }) => key !== os).map(({ key }) => [key, 0])),
      preStartCancelled: perRunner(), batchSize,
      ...(deferred && eligible().length > 0 ? { deferred: true } : {}),
      ...(cacheUnavailable ? { cacheUnavailable: true } : {}),
    };
    const samples = [];
    for (const { key, at } of attempts) {
      const entry = cache.get(key);
      if (!entry) coverage.pending++;
      else if (!entry.samples) coverage.failed++;
      else {
        coverage.fetched++;
        if (entry.partial) coverage.partial++;
        for (const { key: metric, os, field } of jobMetrics) {
          if (entry.samples.some((sample) => sample.kind === os && duration(sample[field]))) continue;
          if (metric === os) coverage.missing[os]++;
          else coverage.missingByMetric[metric]++;
        }
        for (const sample of entry.samples) {
          if (sample.status === "preStartCancelled") coverage.preStartCancelled[sample.kind]++;
        }
        for (const sample of entry.samples) samples.push({ ...sample, at });
      }
    }
    return { samples, coverage, canLoad: coverage.pending > 0 || attempts.some(({ key }) => cache.get(key)?.retryAt != null) };
  };
}

export function buildTimings({ samples, warnings, from, to, step, tzOffsetMs, includeDistribution = false, coverage, canLoad }) {
  const { stepMs, buckets } = buildBuckets(from, to, step, tzOffsetMs);
  const locate = bucketLocator(buckets, stepMs);
  const metrics = {};
  const recent = [];
  const distribution = includeDistribution ? {} : null;
  const definitions = coverage ? jobMetrics : ["test", "gate", "ci", "wait"].map((key) => ({
    key, os: key === "wait" ? "ci" : key, field: key === "wait" ? "waitMs" : "durationMs",
  }));
  for (const { key: kind, os: sampleKind, field } of definitions) {
    const cells = buckets.map(() => []);
    const values = [];
    const records = [];
    let failed = 0;
    const observations = distribution ? (distribution[kind] = []) : null;
    for (const sample of samples) {
      if (sample.kind !== sampleKind) continue;
      const index = locate(sample.at);
      const value = sample[field];
      if (index < 0 || !duration(value)) continue;
      const status = field === "checkMs" ? sample.checkStatus ?? "other" : sample.status;
      if (observations) {
        const { at, taskId, runId, mode, jobId } = sample;
        observations.push({ at, bucket: index, durationMs: value, status, taskId, runId, mode, ...(jobId ? { jobId } : {}) });
      }
      values.push(value);
      cells[index].push(value);
      if (status === "fail" || status === "error") failed++;
      if (!coverage && kind !== "wait") records.push(sample);
    }
    const { count: n, p50, p95 } = percentiles(values);
    const stats = cells.map(percentiles);
    metrics[kind] = {
      n, p50, p95, failed,
      values: stats.map((cell) => cell.p50),
      p95Values: stats.map((cell) => cell.p95),
      counts: stats.map((cell) => cell.count),
    };
    recent.push(...records.sort((a, b) => b.at - a.at).slice(0, 10));
  }
  return { stepMs, buckets, metrics, recent: recent.sort((a, b) => b.at - a.at), warnings, ...(coverage ? { coverage, canLoad } : {}), ...(distribution ? { distribution } : {}) };
}
