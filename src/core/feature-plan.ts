import type { FeatureRequirement } from './feature-receipt.js';
import { INEXACT_NUMBER, parseObservationJson } from './observation-json.js';
import type { PackOrigin, ResolvedVerifyPackConfig } from '../types.js';

export interface FeaturePlanOptions {
  readonly featureMap: NonNullable<ResolvedVerifyPackConfig['featureMap']>;
  readonly drivers: NonNullable<ResolvedVerifyPackConfig['drivers']>;
  readonly isTrusted: (origin: PackOrigin) => boolean;
  readonly bug: boolean;
}

type Entry = FeaturePlanOptions['featureMap'][number];
type Driver = FeaturePlanOptions['drivers'][number];

export interface PlannedFeature {
  readonly entry: Entry;
  readonly driver: Driver;
  readonly requirement: FeatureRequirement;
}

function isText(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== '';
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function canonicalValue(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => (isRecord(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map((key) => [key, entry[key]]))
    : entry));
}

type Canonical = { readonly ok: true; readonly json: string } | { readonly ok: false; readonly problem: 'syntax' | 'number' };

function canonicalJson(raw: string | undefined): Canonical {
  const parsed = raw === undefined ? undefined : parseObservationJson(raw);
  if (parsed === undefined) return { ok: false, problem: 'syntax' };
  return parsed.ok ? { ok: true, json: canonicalValue(parsed.value) } : parsed;
}

export function planFeature(entry: Entry, options: FeaturePlanOptions): PlannedFeature | string {
  const { id, driverId, scenario } = entry;
  if (!isText(id) || !isText(driverId) || (scenario !== undefined && !isText(scenario))) {
    return `Feature "${id}" has a blank id, driver id, or scenario.`;
  }
  if (!options.isTrusted(entry.origin)) return `Feature ${id} comes from a pack that is not trusted.`;
  const [driver, ...others] = options.drivers.filter((candidate) => candidate.id === driverId);
  if (driver === undefined || others.length > 0) return `Feature ${id} needs exactly one driver named ${driverId}.`;
  if (!options.isTrusted(driver.origin)) return `Driver ${driverId} is not trusted.`;
  const parsedExpected = canonicalJson(driver.envTemplate?.['SVEGA_EXPECTED_JSON']);
  if (!parsedExpected.ok) {
    return parsedExpected.problem === 'number'
      ? `Driver ${driverId} expected JSON ${INEXACT_NUMBER}`
      : `Driver ${driverId} has no valid expected JSON.`;
  }
  const expected = parsedExpected.json;
  const requirement: FeatureRequirement = {
    featureId: id, driverId, expected, command: driver.exercise, ...(scenario === undefined ? {} : { scenario }),
  };
  const approved = driver.envTemplate?.['SVEGA_BEFORE_JSON'];
  if (!options.bug && approved === undefined) return { entry, driver, requirement };
  const before = canonicalJson(approved);
  if (!before.ok && before.problem === 'number') return `Driver ${driverId} before observation ${INEXACT_NUMBER}`;
  if (!before.ok || before.json === expected) {
    return `Driver ${driverId} has no approved before observation that differs from the expected value.`;
  }
  if (scenario === undefined) return `Feature ${id} needs a named scenario for its before-run.`;
  return { entry, driver, requirement: { ...requirement, bug: { failureReason: before.json } } };
}
