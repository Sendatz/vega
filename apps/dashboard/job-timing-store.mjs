import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { serialized, writeJsonFile } from "./json-store.mjs";

const VERSION = 1;
const MAX_ENTRIES = 5000;
const MAX_BYTES = 16 * 1024 * 1024;
const ENVELOPE_BYTES = 1024;
const kinds = new Set(["macos", "ubuntu", "windows"]);
const checkStatuses = new Set(["pass", "fail", "error", "cancelled", "other"]);
const statuses = new Set([...checkStatuses, "preStartCancelled"]);
const exclusive = serialized();

const positiveId = (value) => Number.isSafeInteger(value) && value > 0;
const measurement = (value) => value === null || (Number.isFinite(value) && value >= 0);

function parseKey(key) {
  if (typeof key !== "string" || !/^[1-9]\d*\/[1-9]\d*$/.test(key)) return;
  const [runId, attempt] = key.split("/").map(Number);
  if (positiveId(runId) && positiveId(attempt)) return { runId, attempt };
}

function parseSample(value, expectedRunId) {
  const { kind, jobId, runId, durationMs, waitMs, checkMs, checkStatus, status } = value ?? {};
  if (!kinds.has(kind) || !positiveId(jobId) || runId !== expectedRunId ||
      ![durationMs, waitMs, checkMs].every(measurement) ||
      !checkStatuses.has(checkStatus) || !statuses.has(status)) return;
  if (status === "preStartCancelled" && (durationMs !== null || checkMs !== null)) return;
  return { kind, jobId, runId, durationMs, waitMs, checkMs, checkStatus, status };
}

function parseEntry(key, value) {
  const id = parseKey(key);
  if (!id || !Array.isArray(value?.samples) || typeof value.partial !== "boolean") return;
  const samples = value.samples.map((sample) => parseSample(sample, id.runId));
  if (samples.includes(undefined) || new Set(samples.map(({ jobId }) => jobId)).size !== samples.length) return;
  return { samples, partial: value.partial };
}

function merge(target, pairs) {
  for (const pair of pairs) {
    if (!Array.isArray(pair)) continue;
    const [key, value] = pair;
    const entry = parseEntry(key, value);
    if (!entry) continue;
    target.delete(key);
    target.set(key, entry);
  }
  return target;
}

function retain(entries) {
  const latest = new Map();
  for (const key of entries.keys()) {
    const { runId, attempt } = parseKey(key);
    latest.set(runId, Math.max(attempt, latest.get(runId) ?? 0));
  }
  const kept = [];
  let bytes = ENVELOPE_BYTES;
  for (const pair of [...entries].reverse()) {
    const { runId, attempt } = parseKey(pair[0]);
    if (attempt !== latest.get(runId)) continue;
    bytes += JSON.stringify(pair).length + 1;
    if (kept.length === MAX_ENTRIES || bytes > MAX_BYTES) break;
    kept.push(pair);
  }
  return kept.reverse();
}

export function createJobTimingStore(repoRoot, repo) {
  const origin = createHash("sha256").update(repo).digest("hex");
  const file = join(repoRoot, "job-timings-" + origin.slice(0, 16) + ".json");

  async function read() {
    let text;
    try {
      if ((await stat(file)).size > MAX_BYTES) return new Map();
      text = await readFile(file, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return new Map();
      throw error;
    }
    try {
      const saved = JSON.parse(text);
      if (saved?.version !== VERSION || saved.origin !== origin || !Array.isArray(saved.entries)) return new Map();
      return new Map(retain(merge(new Map(), saved.entries)));
    } catch {
      return new Map();
    }
  }

  return {
    load: () => read().catch(() => new Map()),
    async save(entries) {
      try {
        const incoming = merge(new Map(), entries);
        if (incoming.size === 0) return true;
        return await exclusive(async () => {
          const merged = merge(await read(), incoming);
          await writeJsonFile(file, { version: VERSION, origin, entries: retain(merged) });
          return true;
        });
      } catch {
        return false;
      }
    },
  };
}
