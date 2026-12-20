import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type {
  CostLimits, CostMetric, GateFinding, LegacyEffectFlag, NormalizedLegacyUnitBudget,
  NormalizedTestBudgetBaseline, ScarceEffectMetric, TestBudgetRatchetCeilings,
} from '../types.js';
import { execGit, tryListLooseCommitTreeEntries, tryReadLooseBlobUtf8ByOid } from './git.js';
import { classifyRecognizedTestPath, type TestInventorySnapshot } from './test-inventory.js';
import type { UnitModuleFootprint } from './test-module-footprint.js';

export const CONVENTIONAL_TEST_BUDGET_BASELINE_PATHS = [
  '.svega-test-budget.json',
  'scripts/test-budget-baseline.json',
] as const;

export const ALL_SCARCE_EFFECT_METRICS: readonly ScarceEffectMetric[] = [
  'spawnAttempts',
  'workerStarts',
  'realTimerRequests',
  'requestedDelayMs',
  'blockingWaits',
  'networkAttempts',
];

export const BASELINE_UNIT_METRICS: readonly CostMetric[] = [
  'cases',
  'sourceBytes',
  'moduleBytes',
  'fsOps',
  'fixtureBytes',
  ...ALL_SCARCE_EFFECT_METRICS,
];

const POSITIVE_UNIT_METRICS: ReadonlySet<CostMetric> = new Set([
  'cases',
  'sourceBytes',
  'moduleBytes',
]);

const ALLOWED_UNIT_METRIC_KEYS: ReadonlySet<string> = new Set<string>(BASELINE_UNIT_METRICS);
const ALLOWED_SCARCE_METRIC_KEYS: ReadonlySet<string> = new Set<string>(ALL_SCARCE_EFFECT_METRICS);

const LEGACY_FLAG_TO_METRICS: Readonly<Record<LegacyEffectFlag, readonly ScarceEffectMetric[]>> = {
  spawn: ['spawnAttempts'],
  worker: ['workerStarts'],
  timer: ['realTimerRequests', 'requestedDelayMs'],
  wait: ['blockingWaits', 'requestedDelayMs'],
  network: ['networkAttempts'],
};

export type ParsedTestBudgetBaselineResult =
  | { readonly ok: true; readonly baseline: NormalizedTestBudgetBaseline; readonly digest: string }
  | { readonly ok: false; readonly errors: readonly string[] };

export type LoadedTestBudgetBaseline =
  | { readonly kind: 'absent' }
  | { readonly kind: 'invalid'; readonly path: string; readonly errors: readonly string[] }
  | {
      readonly kind: 'present';
      readonly path: string;
      readonly baseline: NormalizedTestBudgetBaseline;
      readonly digest: string;
    };

export function isTestBudgetBaselinePath(relPath: string): boolean {
  const normalized = relPath.replaceAll('\\', '/').replace(/^\.\//, '');
  return normalized === '.svega-test-budget.json' || normalized === 'scripts/test-budget-baseline.json';
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function findDuplicateJsonKey(rawText: string): string | undefined {
  type Frame =
    | { kind: 'object'; seen: Set<string>; expectingKey: boolean }
    | { kind: 'array' };
  const stack: Frame[] = [];
  let i = 0;
  const len = rawText.length;

  const skipWs = (): void => {
    while (i < len) {
      const ch = rawText.charCodeAt(i);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) i += 1;
      else break;
    }
  };

  const readStringEnd = (start: number): number => {
    let idx = start + 1;
    while (idx < len) {
      const ch = rawText.charCodeAt(idx);
      if (ch === 0x5c) {
        idx += 2;
        continue;
      }
      if (ch === 0x22) return idx + 1;
      idx += 1;
    }
    return -1;
  };

  while (i < len) {
    skipWs();
    if (i >= len) break;
    const ch = rawText.charCodeAt(i);
    const top = stack.at(-1);

    if (ch === 0x7b) {
      if (top?.kind === 'object') top.expectingKey = false;
      stack.push({ kind: 'object', seen: new Set<string>(), expectingKey: true });
      i += 1;
      continue;
    }
    if (ch === 0x7d) {
      stack.pop();
      i += 1;
      continue;
    }
    if (ch === 0x5b) {
      if (top?.kind === 'object') top.expectingKey = false;
      stack.push({ kind: 'array' });
      i += 1;
      continue;
    }
    if (ch === 0x5d) {
      stack.pop();
      i += 1;
      continue;
    }
    if (ch === 0x2c) {
      if (top?.kind === 'object') top.expectingKey = true;
      i += 1;
      continue;
    }
    if (ch === 0x3a) {
      if (top?.kind === 'object') top.expectingKey = false;
      i += 1;
      continue;
    }
    if (ch === 0x22) {
      const end = readStringEnd(i);
      if (end < 0) return undefined;
      if (top?.kind === 'object' && top.expectingKey) {
        let decoded: string;
        try {
          decoded = JSON.parse(rawText.slice(i, end)) as string;
        } catch {
          return undefined;
        }
        if (top.seen.has(decoded)) return decoded;
        top.seen.add(decoded);
        top.expectingKey = false;
      }
      i = end;
      continue;
    }
    while (i < len) {
      const c = rawText.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x2c || c === 0x7d || c === 0x5d || c === 0x3a) {
        break;
      }
      i += 1;
    }
  }
  return undefined;
}

function canonicalNormalizedDigest(baseline: NormalizedTestBudgetBaseline): string {
  const orderedDefaults = Object.keys(baseline.newUnitDefaults)
    .sort()
    .map((k) => [k, baseline.newUnitDefaults[k as CostMetric]]);
  const orderedUnits = Object.keys(baseline.legacyUnits)
    .sort()
    .map((unitPath) => {
      const entry = baseline.legacyUnits[unitPath];
      const orderedLimits = entry === undefined
        ? []
        : Object.keys(entry.limits).sort().map((k) => [k, entry.limits[k as CostMetric]]);
      return [unitPath, orderedLimits, entry?.unboundedEffects ?? []];
    });
  return createHash('sha256')
    .update(JSON.stringify({
      schemaVersion: baseline.schemaVersion,
      boundary: baseline.boundary,
      newUnitDefaults: orderedDefaults,
      ratchetCeilings: [
        baseline.ratchetCeilings.maxLegacyUnits,
        baseline.ratchetCeilings.maxTotalLegacyCases,
        baseline.ratchetCeilings.maxTotalLegacySourceBytes,
      ],
      legacyUnits: orderedUnits,
    }))
    .digest('hex');
}

function checkUnknownKeys(
  record: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
  prefix: string,
  errors: string[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      errors.push(`${prefix} contains unsupported key "${key}".`);
    }
  }
}

function parseRatchetCeilings(raw: unknown, errors: string[]): TestBudgetRatchetCeilings | undefined {
  if (!isPlainRecord(raw)) {
    errors.push('ratchetCeilings must be an object.');
    return undefined;
  }
  checkUnknownKeys(
    raw,
    new Set(['maxLegacyUnits', 'maxTotalLegacyCases', 'maxTotalLegacySourceBytes']),
    'ratchetCeilings',
    errors,
  );
  const { maxLegacyUnits, maxTotalLegacyCases, maxTotalLegacySourceBytes } = raw;
  if (!isNonNegativeSafeInt(maxLegacyUnits)) {
    errors.push('ratchetCeilings.maxLegacyUnits must be a non-negative safe integer.');
  }
  if (!isNonNegativeSafeInt(maxTotalLegacyCases)) {
    errors.push('ratchetCeilings.maxTotalLegacyCases must be a non-negative safe integer.');
  }
  if (!isNonNegativeSafeInt(maxTotalLegacySourceBytes)) {
    errors.push('ratchetCeilings.maxTotalLegacySourceBytes must be a non-negative safe integer.');
  }
  if (
    !isNonNegativeSafeInt(maxLegacyUnits)
    || !isNonNegativeSafeInt(maxTotalLegacyCases)
    || !isNonNegativeSafeInt(maxTotalLegacySourceBytes)
  ) {
    return undefined;
  }
  return { maxLegacyUnits, maxTotalLegacyCases, maxTotalLegacySourceBytes };
}

function validateCanonicalUnitPath(unitPath: string): string | undefined {
  if (
    unitPath === ''
    || unitPath.includes('\\')
    || unitPath.startsWith('/')
    || unitPath.startsWith('./')
    || unitPath.includes('//')
  ) {
    return `Invalid legacy unit path "${unitPath}"; expected canonical POSIX relative path.`;
  }
  if (classifyRecognizedTestPath(unitPath) !== 'js-ts') {
    return `Invalid legacy unit path "${unitPath}"; expected recognized JS/TS test file.`;
  }
  return undefined;
}

function exceedsNewUnitDefaults(
  entry: NormalizedLegacyUnitBudget,
  defaults: CostLimits,
): boolean {
  if (entry.unboundedEffects.length > 0) return true;
  for (const metric of BASELINE_UNIT_METRICS) {
    const limit = entry.limits[metric];
    const defaultLimit = defaults[metric];
    if (limit !== undefined && defaultLimit !== undefined && limit > defaultLimit) {
      return true;
    }
  }
  return false;
}

function parseV1Baseline(parsed: Readonly<Record<string, unknown>>): ParsedTestBudgetBaselineResult {
  const errors: string[] = [];
  checkUnknownKeys(
    parsed,
    new Set(['schemaVersion', 'newUnitDefaults', 'ratchetCeilings', 'legacyUnits']),
    'baseline',
    errors,
  );

  const rawDefs = parsed.newUnitDefaults;
  let newUnitDefaults: CostLimits | undefined;
  if (!isPlainRecord(rawDefs)) {
    errors.push('newUnitDefaults must be an object.');
  } else {
    checkUnknownKeys(rawDefs, new Set(['maxCases', 'maxSourceBytes', 'allowedEffects']), 'newUnitDefaults', errors);
    const { maxCases, maxSourceBytes, allowedEffects } = rawDefs;
    if (!isPositiveSafeInt(maxCases)) {
      errors.push('newUnitDefaults.maxCases must be a positive safe integer.');
    }
    if (!isPositiveSafeInt(maxSourceBytes)) {
      errors.push('newUnitDefaults.maxSourceBytes must be a positive safe integer.');
    }
    if (!Array.isArray(allowedEffects) || allowedEffects.length !== 0) {
      errors.push('newUnitDefaults.allowedEffects must be empty.');
    }
    if (isPositiveSafeInt(maxCases) && isPositiveSafeInt(maxSourceBytes) && Array.isArray(allowedEffects) && allowedEffects.length === 0) {
      newUnitDefaults = {
        cases: maxCases,
        sourceBytes: maxSourceBytes,
        spawnAttempts: 0,
        workerStarts: 0,
        realTimerRequests: 0,
        requestedDelayMs: 0,
        blockingWaits: 0,
        networkAttempts: 0,
      };
    }
  }

  const ratchetCeilings = parseRatchetCeilings(parsed.ratchetCeilings, errors);
  const rawLegacy = parsed.legacyUnits;
  const legacyUnits: Record<string, NormalizedLegacyUnitBudget> = {};
  let sumCases = 0;
  let sumBytes = 0;

  if (!isPlainRecord(rawLegacy)) {
    errors.push('legacyUnits must be an object map.');
  } else {
    const keys = Object.keys(rawLegacy);
    for (let idx = 0; idx < keys.length; idx += 1) {
      const unitPath = keys[idx];
      if (unitPath === undefined) continue;
      const prevKey = idx > 0 ? keys[idx - 1] : undefined;
      if (prevKey !== undefined && prevKey >= unitPath) {
        errors.push(`legacyUnits keys must be strictly sorted (${prevKey} >= ${unitPath}).`);
        break;
      }
      const pathErr = validateCanonicalUnitPath(unitPath);
      if (pathErr !== undefined) {
        errors.push(pathErr);
        continue;
      }
      const entry = rawLegacy[unitPath];
      if (!isPlainRecord(entry)) {
        errors.push(`Malformed legacy budget entry for ${unitPath}.`);
        continue;
      }
      checkUnknownKeys(entry, new Set(['maxCases', 'maxSourceBytes', 'allowedEffects']), `legacyUnits["${unitPath}"]`, errors);
      const { maxCases, maxSourceBytes, allowedEffects } = entry;
      if (!isPositiveSafeInt(maxCases) || !isPositiveSafeInt(maxSourceBytes) || !Array.isArray(allowedEffects)) {
        errors.push(`Malformed legacy budget entry for ${unitPath}.`);
        continue;
      }
      const seenFlags = new Set<string>();
      const unboundedSet = new Set<ScarceEffectMetric>();
      let flagsValid = true;
      for (const flag of allowedEffects as readonly unknown[]) {
        if (typeof flag !== 'string' || !Object.hasOwn(LEGACY_FLAG_TO_METRICS, flag)) {
          errors.push(`Unsupported allowedEffects flag "${String(flag)}" in ${unitPath}.`);
          flagsValid = false;
          break;
        }
        if (seenFlags.has(flag)) {
          errors.push(`Duplicate allowedEffects flag "${flag}" in ${unitPath}.`);
          flagsValid = false;
          break;
        }
        seenFlags.add(flag);
        for (const metric of LEGACY_FLAG_TO_METRICS[flag as LegacyEffectFlag]) {
          unboundedSet.add(metric);
        }
      }
      if (!flagsValid) continue;

      const unitLimits: Partial<Record<CostMetric, number>> = {
        cases: maxCases,
        sourceBytes: maxSourceBytes,
      };
      for (const scarce of ALL_SCARCE_EFFECT_METRICS) {
        if (!unboundedSet.has(scarce)) {
          unitLimits[scarce] = 0;
        }
      }
      const normalizedEntry: NormalizedLegacyUnitBudget = {
        limits: unitLimits,
        unboundedEffects: ALL_SCARCE_EFFECT_METRICS.filter((m) => unboundedSet.has(m)),
      };
      if (newUnitDefaults !== undefined && !exceedsNewUnitDefaults(normalizedEntry, newUnitDefaults)) {
        errors.push(`${unitPath} satisfies pure zero-effect defaults and must be removed from legacyUnits.`);
        continue;
      }
      const nextSumCases = sumCases + maxCases;
      const nextSumBytes = sumBytes + maxSourceBytes;
      if (!Number.isSafeInteger(nextSumCases) || !Number.isSafeInteger(nextSumBytes)) {
        errors.push('Total legacy cases or sourceBytes overflowed safe integer range.');
        break;
      }
      sumCases = nextSumCases;
      sumBytes = nextSumBytes;
      legacyUnits[unitPath] = normalizedEntry;
    }

    if (ratchetCeilings !== undefined) {
      if (keys.length > ratchetCeilings.maxLegacyUnits) {
        errors.push(`legacyUnits count (${keys.length}) exceeds ratchetCeilings.maxLegacyUnits (${ratchetCeilings.maxLegacyUnits}).`);
      }
      if (sumCases > ratchetCeilings.maxTotalLegacyCases) {
        errors.push(`total legacy cases (${sumCases}) exceeds ratchetCeilings.maxTotalLegacyCases (${ratchetCeilings.maxTotalLegacyCases}).`);
      }
      if (sumBytes > ratchetCeilings.maxTotalLegacySourceBytes) {
        errors.push(`total legacy sourceBytes (${sumBytes}) exceeds ratchetCeilings.maxTotalLegacySourceBytes (${ratchetCeilings.maxTotalLegacySourceBytes}).`);
      }
    }
  }

  if (errors.length > 0 || newUnitDefaults === undefined || ratchetCeilings === undefined) {
    return { ok: false, errors };
  }
  const baseline: NormalizedTestBudgetBaseline = {
    schemaVersion: 1,
    boundary: 'node-unit-v1',
    newUnitDefaults,
    ratchetCeilings,
    legacyUnits,
  };
  return { ok: true, baseline, digest: canonicalNormalizedDigest(baseline) };
}

function parseV2LimitsMap(
  raw: unknown,
  label: string,
  requireAllZeroScarce: boolean,
  errors: string[],
): CostLimits | undefined {
  if (!isPlainRecord(raw)) {
    errors.push(`${label} must be an object.`);
    return undefined;
  }
  checkUnknownKeys(raw, ALLOWED_UNIT_METRIC_KEYS, label, errors);
  const out: Partial<Record<CostMetric, number>> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!ALLOWED_UNIT_METRIC_KEYS.has(key)) continue;
    const metric = key as CostMetric;
    if (POSITIVE_UNIT_METRICS.has(metric)) {
      if (!isPositiveSafeInt(val)) {
        errors.push(`${label}.${key} must be a positive safe integer.`);
        continue;
      }
      out[metric] = val;
    } else {
      if (!isNonNegativeSafeInt(val)) {
        errors.push(`${label}.${key} must be a non-negative safe integer.`);
        continue;
      }
      out[metric] = val;
    }
  }
  if (out.cases === undefined) errors.push(`${label}.cases is required.`);
  if (out.sourceBytes === undefined) errors.push(`${label}.sourceBytes is required.`);
  if (requireAllZeroScarce) {
    for (const scarce of ALL_SCARCE_EFFECT_METRICS) {
      if (out[scarce] !== 0) {
        errors.push(`${label}.${scarce} must equal 0.`);
      }
    }
  }
  return out;
}

function parseV2Baseline(parsed: Readonly<Record<string, unknown>>): ParsedTestBudgetBaselineResult {
  const errors: string[] = [];
  checkUnknownKeys(
    parsed,
    new Set(['schemaVersion', 'boundary', 'newUnitDefaults', 'ratchetCeilings', 'legacyUnits']),
    'baseline',
    errors,
  );
  const rawBoundary = parsed.boundary;
  let boundary = 'node-unit-v2';
  if (rawBoundary !== undefined) {
    if (typeof rawBoundary !== 'string' || rawBoundary.trim() === '') {
      errors.push('boundary must be a non-empty string when provided.');
    } else {
      boundary = rawBoundary.trim();
    }
  }

  const newUnitDefaults = parseV2LimitsMap(parsed.newUnitDefaults, 'newUnitDefaults', true, errors);
  const ratchetCeilings = parseRatchetCeilings(parsed.ratchetCeilings, errors);
  const rawLegacy = parsed.legacyUnits;
  const legacyUnits: Record<string, NormalizedLegacyUnitBudget> = {};
  let sumCases = 0;
  let sumBytes = 0;

  if (!isPlainRecord(rawLegacy)) {
    errors.push('legacyUnits must be an object map.');
  } else {
    const keys = Object.keys(rawLegacy);
    for (let idx = 0; idx < keys.length; idx += 1) {
      const unitPath = keys[idx];
      if (unitPath === undefined) continue;
      const prevKey = idx > 0 ? keys[idx - 1] : undefined;
      if (prevKey !== undefined && prevKey >= unitPath) {
        errors.push(`legacyUnits keys must be strictly sorted (${prevKey} >= ${unitPath}).`);
        break;
      }
      const pathErr = validateCanonicalUnitPath(unitPath);
      if (pathErr !== undefined) {
        errors.push(pathErr);
        continue;
      }
      const entry = rawLegacy[unitPath];
      if (!isPlainRecord(entry)) {
        errors.push(`Malformed legacy budget entry for ${unitPath}.`);
        continue;
      }
      checkUnknownKeys(entry, new Set(['limits', 'unboundedEffects']), `legacyUnits["${unitPath}"]`, errors);
      const rawLimits = parseV2LimitsMap(entry.limits, `legacyUnits["${unitPath}"].limits`, false, errors);
      const unboundedSet = new Set<ScarceEffectMetric>();
      if (entry.unboundedEffects !== undefined) {
        if (!Array.isArray(entry.unboundedEffects)) {
          errors.push(`legacyUnits["${unitPath}"].unboundedEffects must be an array when provided.`);
          continue;
        }
        for (const item of entry.unboundedEffects as readonly unknown[]) {
          if (typeof item !== 'string' || !ALLOWED_SCARCE_METRIC_KEYS.has(item)) {
            errors.push(`Unsupported unboundedEffects metric "${String(item)}" in ${unitPath}.`);
            continue;
          }
          const typed = item as ScarceEffectMetric;
          if (unboundedSet.has(typed)) {
            errors.push(`Duplicate unboundedEffects metric "${typed}" in ${unitPath}.`);
            continue;
          }
          if (rawLimits !== undefined && rawLimits[typed] !== undefined) {
            errors.push(`${unitPath} cannot declare "${typed}" in both limits and unboundedEffects.`);
            continue;
          }
          unboundedSet.add(typed);
        }
      }
      if (rawLimits === undefined || rawLimits.cases === undefined || rawLimits.sourceBytes === undefined) {
        continue;
      }

      const timerUnbounded = unboundedSet.has('realTimerRequests');
      const waitUnbounded = unboundedSet.has('blockingWaits');
      const delayUnbounded = unboundedSet.has('requestedDelayMs');
      const timerFinite = rawLimits.realTimerRequests ?? 0;
      const waitFinite = rawLimits.blockingWaits ?? 0;
      const hasAnyTimerOrWait = timerUnbounded || waitUnbounded || timerFinite > 0 || waitFinite > 0;
      if (delayUnbounded && !hasAnyTimerOrWait) {
        errors.push(`${unitPath} cannot allow unbounded requestedDelayMs when realTimerRequests and blockingWaits are 0.`);
        continue;
      }
      if (!delayUnbounded && rawLimits.requestedDelayMs !== undefined && rawLimits.requestedDelayMs > 0 && !hasAnyTimerOrWait) {
        errors.push(`${unitPath} cannot allow positive requestedDelayMs when realTimerRequests and blockingWaits are 0.`);
        continue;
      }
      if (hasAnyTimerOrWait && !delayUnbounded && rawLimits.requestedDelayMs === undefined) {
        errors.push(`${unitPath} must specify limits.requestedDelayMs (or unboundedEffects) when timers or waits are allowed.`);
        continue;
      }

      const expandedLimits: Partial<Record<CostMetric, number>> = { ...rawLimits };
      if (newUnitDefaults !== undefined) {
        for (const metric of ['moduleBytes', 'fsOps', 'fixtureBytes'] as const) {
          if (expandedLimits[metric] === undefined && newUnitDefaults[metric] !== undefined) {
            expandedLimits[metric] = newUnitDefaults[metric];
          }
        }
      }
      for (const scarce of ALL_SCARCE_EFFECT_METRICS) {
        if (!unboundedSet.has(scarce) && expandedLimits[scarce] === undefined) {
          expandedLimits[scarce] = 0;
        }
      }

      const normalizedEntry: NormalizedLegacyUnitBudget = {
        limits: expandedLimits,
        unboundedEffects: ALL_SCARCE_EFFECT_METRICS.filter((m) => unboundedSet.has(m)),
      };
      if (newUnitDefaults !== undefined && !exceedsNewUnitDefaults(normalizedEntry, newUnitDefaults)) {
        errors.push(`${unitPath} satisfies pure zero-effect defaults and must be removed from legacyUnits.`);
        continue;
      }

      const nextSumCases = sumCases + rawLimits.cases;
      const nextSumBytes = sumBytes + rawLimits.sourceBytes;
      if (!Number.isSafeInteger(nextSumCases) || !Number.isSafeInteger(nextSumBytes)) {
        errors.push('Total legacy cases or sourceBytes overflowed safe integer range.');
        break;
      }
      sumCases = nextSumCases;
      sumBytes = nextSumBytes;
      legacyUnits[unitPath] = normalizedEntry;
    }

    if (ratchetCeilings !== undefined) {
      if (keys.length > ratchetCeilings.maxLegacyUnits) {
        errors.push(`legacyUnits count (${keys.length}) exceeds ratchetCeilings.maxLegacyUnits (${ratchetCeilings.maxLegacyUnits}).`);
      }
      if (sumCases > ratchetCeilings.maxTotalLegacyCases) {
        errors.push(`total legacy cases (${sumCases}) exceeds ratchetCeilings.maxTotalLegacyCases (${ratchetCeilings.maxTotalLegacyCases}).`);
      }
      if (sumBytes > ratchetCeilings.maxTotalLegacySourceBytes) {
        errors.push(`total legacy sourceBytes (${sumBytes}) exceeds ratchetCeilings.maxTotalLegacySourceBytes (${ratchetCeilings.maxTotalLegacySourceBytes}).`);
      }
    }
  }

  if (errors.length > 0 || newUnitDefaults === undefined || ratchetCeilings === undefined) {
    return { ok: false, errors };
  }
  const baseline: NormalizedTestBudgetBaseline = {
    schemaVersion: 2,
    boundary,
    newUnitDefaults,
    ratchetCeilings,
    legacyUnits,
  };
  return { ok: true, baseline, digest: canonicalNormalizedDigest(baseline) };
}

export function parseTestBudgetBaseline(rawText: string): ParsedTestBudgetBaselineResult {
  const dupKey = findDuplicateJsonKey(rawText);
  if (dupKey !== undefined) {
    return { ok: false, errors: [`Duplicate JSON key "${dupKey}" is forbidden in test-budget baseline.`] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (err) {
    return {
      ok: false,
      errors: [`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
  if (!isPlainRecord(parsed)) {
    return { ok: false, errors: ['Test-budget baseline root must be a JSON object.'] };
  }
  if (parsed.schemaVersion === 1) {
    return parseV1Baseline(parsed);
  }
  if (parsed.schemaVersion === 2) {
    return parseV2Baseline(parsed);
  }
  return { ok: false, errors: ['schemaVersion must equal 1 or 2.'] };
}

export function effectiveUnitMetricCeiling(
  baseline: NormalizedTestBudgetBaseline,
  unitPath: string,
  metric: CostMetric,
): number | 'unbounded' {
  const legacy = Object.hasOwn(baseline.legacyUnits, unitPath) ? baseline.legacyUnits[unitPath] : undefined;
  if (legacy !== undefined) {
    if (ALLOWED_SCARCE_METRIC_KEYS.has(metric) && legacy.unboundedEffects.includes(metric as ScarceEffectMetric)) {
      return 'unbounded';
    }
    const explicit = legacy.limits[metric];
    if (explicit !== undefined) return explicit;
    const def = baseline.newUnitDefaults[metric];
    return def !== undefined ? def : 'unbounded';
  }
  const def = baseline.newUnitDefaults[metric];
  return def !== undefined ? def : 'unbounded';
}

export function compareTestBudgetBaselines(
  base: NormalizedTestBudgetBaseline,
  candidate: NormalizedTestBudgetBaseline,
): readonly string[] {
  const violations: string[] = [];

  if (candidate.schemaVersion < base.schemaVersion) {
    violations.push(`Downgraded schemaVersion: ${base.schemaVersion} to ${candidate.schemaVersion}`);
  }

  for (const metric of BASELINE_UNIT_METRICS) {
    const baseDef = base.newUnitDefaults[metric];
    const candDef = candidate.newUnitDefaults[metric];
    if (baseDef === undefined) continue;
    if (candDef === undefined) {
      violations.push(`Removed newUnitDefaults.${metric} (was ${baseDef})`);
    } else if (candDef > baseDef) {
      violations.push(`Raised newUnitDefaults.${metric}: ${baseDef} to ${candDef}`);
    }
  }

  for (const field of ['maxLegacyUnits', 'maxTotalLegacyCases', 'maxTotalLegacySourceBytes'] as const) {
    const baseCap = base.ratchetCeilings[field];
    const candCap = candidate.ratchetCeilings[field];
    if (candCap > baseCap) {
      violations.push(`Raised ratchetCeilings.${field}: ${baseCap} to ${candCap}`);
    }
  }

  for (const unitPath of Object.keys(candidate.legacyUnits)) {
    if (!Object.hasOwn(base.legacyUnits, unitPath)) {
      violations.push(`Added new legacy unit exemption: ${unitPath}`);
      continue;
    }
    for (const metric of BASELINE_UNIT_METRICS) {
      const baseCap = effectiveUnitMetricCeiling(base, unitPath, metric);
      const candCap = effectiveUnitMetricCeiling(candidate, unitPath, metric);
      if (baseCap === 'unbounded') continue;
      if (candCap === 'unbounded') {
        violations.push(`Loosened ${unitPath} ${metric}: ${baseCap} to unbounded`);
      } else if (candCap > baseCap) {
        violations.push(`Raised ${unitPath} ${metric}: ${baseCap} to ${candCap}`);
      }
    }
  }

  return violations;
}

async function readRegularNonSymlinkWorkingFile(
  worktreeRoot: string,
  relPath: string,
): Promise<{ readonly kind: 'absent' } | { readonly kind: 'invalid'; readonly error: string } | { readonly kind: 'file'; readonly text: string }> {
  const rootAbs = resolve(worktreeRoot);
  const rootReal = await realpath(rootAbs).catch(() => undefined);
  if (rootReal === undefined) {
    return { kind: 'invalid', error: `Unable to resolve worktree root for ${relPath}.` };
  }
  const segments = relPath.split('/');
  let current = rootAbs;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg === undefined) continue;
    current = join(current, seg);
    const st = await lstat(current).catch((err: unknown) => {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return undefined;
      throw err;
    });
    if (st === undefined) return { kind: 'absent' };
    if (st.isSymbolicLink()) {
      return { kind: 'invalid', error: `${relPath} cannot traverse or target a symbolic link.` };
    }
    const isLeaf = i === segments.length - 1;
    if (isLeaf && !st.isFile()) {
      return { kind: 'invalid', error: `${relPath} must be a regular file.` };
    }
    if (!isLeaf && !st.isDirectory()) {
      return { kind: 'invalid', error: `${relPath} parent path is not a plain directory.` };
    }
  }
  const fileReal = await realpath(current).catch(() => undefined);
  if (fileReal !== join(rootReal, ...segments)) {
    return { kind: 'invalid', error: `${relPath} resolved outside canonical worktree path.` };
  }
  const text = await readFile(current, 'utf8');
  return { kind: 'file', text };
}

export async function readWorkingTreeTestBudgetBaseline(worktreeRoot: string): Promise<LoadedTestBudgetBaseline> {
  const found: { readonly path: string; readonly text: string }[] = [];
  for (const relPath of CONVENTIONAL_TEST_BUDGET_BASELINE_PATHS) {
    const res = await readRegularNonSymlinkWorkingFile(worktreeRoot, relPath);
    if (res.kind === 'invalid') {
      return { kind: 'invalid', path: relPath, errors: [res.error] };
    }
    if (res.kind === 'file') {
      found.push({ path: relPath, text: res.text });
    }
  }
  if (found.length === 0) return { kind: 'absent' };
  if (found.length > 1) {
    return {
      kind: 'invalid',
      path: found[0]?.path ?? '.svega-test-budget.json',
      errors: [
        `Ambiguous test-budget baseline: both ${CONVENTIONAL_TEST_BUDGET_BASELINE_PATHS[0]} and ${CONVENTIONAL_TEST_BUDGET_BASELINE_PATHS[1]} exist.`,
      ],
    };
  }
  const single = found[0];
  if (single === undefined) return { kind: 'absent' };
  const parsed = parseTestBudgetBaseline(single.text);
  if (!parsed.ok) {
    return { kind: 'invalid', path: single.path, errors: parsed.errors };
  }
  return {
    kind: 'present',
    path: single.path,
    baseline: parsed.baseline,
    digest: parsed.digest,
  };
}

export async function readRevisionTestBudgetBaseline(
  worktreeRoot: string,
  revision: string,
): Promise<LoadedTestBudgetBaseline> {
  const entries: { readonly mode: string; readonly type: string; readonly oid: string; readonly path: string }[] = [];
  const fastTree = await tryListLooseCommitTreeEntries(worktreeRoot, revision);
  if (fastTree !== undefined) {
    for (const item of fastTree) {
      if (!isTestBudgetBaselinePath(item.path)) continue;
      const type = item.mode === '160000' ? 'commit' : 'blob';
      entries.push({ mode: item.mode, type, oid: item.oid, path: item.path });
    }
  } else {
    const rawTree = await execGit(worktreeRoot, [
      'ls-tree', '-z', '--full-tree', revision, '--', ...CONVENTIONAL_TEST_BUDGET_BASELINE_PATHS,
    ]);
    for (const record of rawTree.split('\0')) {
      if (record === '') continue;
      const tab = record.indexOf('\t');
      if (tab < 0) continue;
      const meta = record.slice(0, tab).trim().split(/\s+/);
      const mode = meta[0];
      const type = meta[1];
      const oid = meta[2];
      const path = record.slice(tab + 1);
      if (mode !== undefined && type !== undefined && oid !== undefined && isTestBudgetBaselinePath(path)) {
        entries.push({ mode, type, oid, path });
      }
    }
  }
  if (entries.length === 0) return { kind: 'absent' };
  if (entries.length > 1) {
    return {
      kind: 'invalid',
      path: entries[0]?.path ?? '.svega-test-budget.json',
      errors: [
        `Ambiguous test-budget baseline at ${revision}: both ${CONVENTIONAL_TEST_BUDGET_BASELINE_PATHS[0]} and ${CONVENTIONAL_TEST_BUDGET_BASELINE_PATHS[1]} exist.`,
      ],
    };
  }
  const entry = entries[0];
  if (entry === undefined) return { kind: 'absent' };
  if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) {
    return {
      kind: 'invalid',
      path: entry.path,
      errors: [`${entry.path} at ${revision} is not a regular file blob (mode ${entry.mode}).`],
    };
  }
  const fastText = await tryReadLooseBlobUtf8ByOid(worktreeRoot, entry.oid);
  const rawText = fastText ?? await execGit(worktreeRoot, ['cat-file', 'blob', entry.oid]);
  const parsed = parseTestBudgetBaseline(rawText);
  if (!parsed.ok) {
    return { kind: 'invalid', path: entry.path, errors: parsed.errors };
  }
  return {
    kind: 'present',
    path: entry.path,
    baseline: parsed.baseline,
    digest: parsed.digest,
  };
}

export function auditBaselineAgainstInventory(
  baseline: NormalizedTestBudgetBaseline,
  baselinePath: string,
  inventory: TestInventorySnapshot,
  moduleFootprints?: ReadonlyMap<string, UnitModuleFootprint>,
): readonly GateFinding[] {
  const findings: GateFinding[] = [];
  const byPath = new Map(inventory.units.map((u) => [u.path, u]));

  for (const [unitPath, legacy] of Object.entries(baseline.legacyUnits)) {
    const unit = byPath.get(unitPath);
    if (unit === undefined) {
      findings.push({
        tool: 'test-budget',
        ruleId: 'test-budget/baseline-stale-unit',
        file: baselinePath,
        line: 1,
        severity: 'error',
        message: `Legacy unit ${unitPath} no longer exists; prune it from ${baselinePath}.`,
        fixHint: `Remove ${unitPath} from legacyUnits and lower ratchetCeilings accordingly.`,
      });
      continue;
    }
    const maxBytes = legacy.limits.sourceBytes;
    if (maxBytes !== undefined && unit.sourceBytes > maxBytes) {
      findings.push({
        tool: 'test-budget',
        ruleId: 'test-budget/sourceBytes',
        file: unitPath,
        line: 1,
        severity: 'error',
        message: `${unitPath} (${unit.sourceBytes} bytes) exceeds its ratcheted sourceBytes ceiling (${maxBytes}).`,
        fixHint: 'Keep test units small and focused; split new scenarios into pure zero-effect unit test files.',
      });
    }
    const maxModBytes = legacy.limits.moduleBytes;
    const modFootprint = moduleFootprints?.get(unitPath);
    if (maxModBytes !== undefined && modFootprint !== undefined && modFootprint.moduleBytes > maxModBytes) {
      findings.push({
        tool: 'test-budget',
        ruleId: 'test-budget/moduleBytes',
        file: unitPath,
        line: 1,
        severity: 'error',
        message: `${unitPath} (${modFootprint.moduleBytes} moduleBytes) exceeds its ratcheted moduleBytes ceiling (${maxModBytes}).`,
        fixHint: 'Import narrow leaf/core modules instead of pulling heavier dependency graphs into legacy test units.',
      });
    }
  }

  const defaultMaxBytes = baseline.newUnitDefaults.sourceBytes;
  const defaultMaxModBytes = baseline.newUnitDefaults.moduleBytes;
  for (const unit of inventory.units) {
    if (unit.family !== 'js-ts' || Object.hasOwn(baseline.legacyUnits, unit.path)) continue;
    if (defaultMaxBytes !== undefined && unit.sourceBytes > defaultMaxBytes) {
      findings.push({
        tool: 'test-budget',
        ruleId: 'test-budget/sourceBytes',
        file: unit.path,
        line: 1,
        severity: 'error',
        message: `${unit.path} (${unit.sourceBytes} bytes) exceeds pure unit sourceBytes budget (${defaultMaxBytes}).`,
        fixHint: 'Split independent scenarios into focused pure unit test files.',
      });
    }
    const modFootprint = moduleFootprints?.get(unit.path);
    if (defaultMaxModBytes !== undefined && modFootprint !== undefined && modFootprint.moduleBytes > defaultMaxModBytes) {
      findings.push({
        tool: 'test-budget',
        ruleId: 'test-budget/moduleBytes',
        file: unit.path,
        line: 1,
        severity: 'error',
        message: `${unit.path} (${modFootprint.moduleBytes} moduleBytes) exceeds pure unit moduleBytes budget (${defaultMaxModBytes}).`,
        fixHint: 'Import narrow leaf/core modules instead of pulling heavyweight compiler or CLI bundles into unit tests.',
      });
    }
  }

  return findings;
}
