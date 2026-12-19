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

export function ciTimings(runs) {
  const latest = new Map();
  for (const run of runs ?? []) {
    const key = Number.isSafeInteger(run.databaseId) ? run.databaseId :
      JSON.stringify([run.headSha, run.createdAt, run.startedAt, run.updatedAt]);
    const previous = latest.get(key);
    if (!previous || (run.attempt ?? 0) > (previous.attempt ?? 0) ||
        ((run.attempt ?? 0) === (previous.attempt ?? 0) && run.updatedAt > previous.updatedAt))
      latest.set(key, run);
  }
  const samples = [];
  for (const [key, run] of latest) {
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

export function buildTimings({ samples, warnings, from, to, step, tzOffsetMs }) {
  const { stepMs, buckets } = buildBuckets(from, to, step, tzOffsetMs);
  const locate = bucketLocator(buckets, stepMs);
  const metrics = {};
  const recent = [];
  for (const kind of ["test", "gate", "ci", "wait"]) {
    const cells = buckets.map(() => []);
    const values = [];
    const records = [];
    let failed = 0;
    for (const sample of samples) {
      if (sample.kind !== (kind === "wait" ? "ci" : kind)) continue;
      const index = locate(sample.at);
      const value = kind === "wait" ? sample.waitMs : sample.durationMs;
      if (index < 0 || !duration(value)) continue;
      values.push(value);
      cells[index].push(value);
      if (sample.status === "fail" || sample.status === "error") failed++;
      if (kind !== "wait") records.push(sample);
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
  return { stepMs, buckets, metrics, recent: recent.sort((a, b) => b.at - a.at), warnings };
}
