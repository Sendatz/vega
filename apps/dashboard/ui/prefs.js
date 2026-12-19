import { readStorage, writeStorage, removeStorage } from "./storage.js";

export const prefsKey = "vega.prefs.v1";

const legacyFields = {
  theme: "vega.theme",
  language: "vega.language",
  refresh: "vega.refresh",
  trend: "vega.trend.v2",
  recentCount: "vega.recentCount",
  drawerDisplay: ["vega.drawerDisplay", "object"],
};
const legacyScopes = {
  ciSlo: (scope) => "vega.ci-slo." + scope,
  statusChart: (scope) => "vega.statusChart.v1." + encodeURIComponent(scope),
  records: (scope) => scope,
};
// Older tabs and the pre-paint theme script still read these keys.
const mirrored = { theme: "vega.theme", language: "vega.language" };

let fallback = {};

const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function parse(text) {
  try {
    const value = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function load() {
  const text = readStorage(prefsKey);
  if (text == null) return fallback;
  return parse(text) ?? {};
}

function save(prefs) {
  const stored = writeStorage(prefsKey, JSON.stringify(prefs));
  fallback = stored ? {} : prefs;
  return stored;
}

function legacyValue(key, kind) {
  const raw = readStorage(key);
  if (raw == null) return undefined;
  if (kind === "object") return parse(raw) ?? undefined;
  return raw;
}

export function getPref(name) {
  const prefs = load();
  if (prefs[name] !== undefined) return prefs[name];
  const legacy = legacyFields[name];
  if (!legacy) return undefined;
  const [key, kind] = Array.isArray(legacy) ? legacy : [legacy];
  const value = legacyValue(key, kind);
  if (value === undefined) return undefined;
  save({ ...prefs, [name]: value });
  if (!(name in mirrored)) removeStorage(key);
  return value;
}

export function setPref(name, value) {
  const stored = save({ ...load(), [name]: value });
  if (name in mirrored) writeStorage(mirrored[name], String(value));
  return stored;
}

export function getScoped(name, scope) {
  const prefs = load();
  const bucket = isObject(prefs[name]) ? prefs[name] : {};
  if (bucket[scope] !== undefined) return bucket[scope];
  const legacyKey = legacyScopes[name]?.(scope);
  if (!legacyKey) return undefined;
  const kind = name === "ciSlo" ? "text" : "object";
  const value = legacyValue(legacyKey, kind);
  if (value === undefined) return undefined;
  const migrated = name === "ciSlo" ? Number(value) : value;
  save({ ...prefs, [name]: { ...bucket, [scope]: migrated } });
  removeStorage(legacyKey);
  return migrated;
}

export function setScoped(name, scope, value) {
  const prefs = load();
  const bucket = isObject(prefs[name]) ? { ...prefs[name] } : {};
  if (value === undefined) delete bucket[scope];
  else bucket[scope] = value;
  return save({ ...prefs, [name]: bucket });
}

export function getObjectPref(name) {
  const value = getPref(name);
  return isObject(value) ? value : {};
}
