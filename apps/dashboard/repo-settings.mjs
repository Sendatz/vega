import { join } from "node:path";
import { STEPS } from "./buckets.mjs";
import { fileStamp, readJsonFile, serialized, writeJsonFile } from "./json-store.mjs";

export const DEFAULT_REPO_SETTINGS = Object.freeze({
  staleMinutes: 1440,
  targetMergesPerDay: 100,
  slo: Object.freeze({ ciTarget: 99, cycleP95TargetMinutes: null, firstPassTarget: null, windowDays: 7 }),
  ciWorkflowName: "CI",
  ciBranch: "main",
  defaultStep: "auto",
  notificationsEnabled: false,
});

const text = (name, max) => (value) => {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max || /[\u0000-\u001f]/.test(value))
    throw new RangeError("Invalid " + name);
  return value.trim();
};
const integer = (name, min, max) => (value) => {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError("Invalid " + name);
  return value;
};
const number = (name, min, max, { minExclusive = false } = {}) => (value) => {
  if (!Number.isFinite(value) || (minExclusive ? value <= min : value < min) || value > max)
    throw new RangeError("Invalid " + name);
  return value;
};
const nullable = (check) => (value) => (value === null ? null : check(value));

const SLO_FIELDS = {
  ciTarget: nullable(number("slo.ciTarget", 50, 100)),
  cycleP95TargetMinutes: nullable(number("slo.cycleP95TargetMinutes", 0, 525_600, { minExclusive: true })),
  firstPassTarget: nullable(number("slo.firstPassTarget", 1, 100)),
  windowDays: integer("slo.windowDays", 1, 90),
};
const FIELDS = {
  notificationsEnabled: (value) => {
    if (typeof value !== "boolean") throw new RangeError("Invalid notificationsEnabled");
    return value;
  },
  staleMinutes: integer("staleMinutes", 1, 525_600),
  targetMergesPerDay: number("targetMergesPerDay", 0, 1_000_000, { minExclusive: true }),
  ciWorkflowName: text("ciWorkflowName", 100),
  ciBranch: text("ciBranch", 255),
  defaultStep: (value) => {
    if (value !== "auto" && !(typeof value === "string" && Object.hasOwn(STEPS, value)))
      throw new RangeError("Invalid defaultStep");
    return value;
  },
};

const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function apply(base, patch, fields, prefix = "") {
  for (const key of Object.keys(patch))
    if (!Object.hasOwn(fields, key) && !(prefix === "" && key === "slo"))
      throw new RangeError("Unknown setting " + prefix + key);
  const result = { ...base };
  for (const [key, check] of Object.entries(fields))
    if (Object.hasOwn(patch, key)) result[key] = check(patch[key]);
  if (prefix === "" && Object.hasOwn(patch, "slo")) {
    if (!plain(patch.slo)) throw new RangeError("Invalid slo");
    result.slo = apply(base.slo, patch.slo, SLO_FIELDS, "slo.");
  }
  return result;
}

export function normalizeRepoSettings(patch, base = DEFAULT_REPO_SETTINGS) {
  if (!plain(patch)) throw new RangeError("Invalid settings");
  return apply(base, patch, FIELDS);
}

function stored(raw) {
  const settings = { ...DEFAULT_REPO_SETTINGS, slo: { ...DEFAULT_REPO_SETTINGS.slo } };
  if (!plain(raw)) return settings;
  for (const [key, check] of Object.entries(FIELDS))
    try {
      if (Object.hasOwn(raw, key)) settings[key] = check(raw[key]);
    } catch {}
  if (plain(raw.slo))
    for (const [key, check] of Object.entries(SLO_FIELDS))
      try {
        if (Object.hasOwn(raw.slo, key)) settings.slo[key] = check(raw.slo[key]);
      } catch {}
  return settings;
}

export function createRepoSettings({ root }) {
  const file = join(root, "dashboard-settings.json");
  const exclusive = serialized();
  let cached;
  const get = async () => {
    const stamp = await fileStamp(file);
    if (cached?.stamp !== stamp)
      cached = { stamp, settings: readJsonFile(file).then(stored) };
    return cached.settings;
  };
  return {
    get,
    save: (patch) =>
      exclusive(async () => {
        const next = normalizeRepoSettings(patch, await get());
        await writeJsonFile(file, next);
        cached = undefined;
        return next;
      }),
  };
}
