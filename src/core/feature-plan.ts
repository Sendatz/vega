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

type ObservationProblem = 'absent' | 'syntax' | 'number';
type Canonical = { readonly ok: true; readonly json: string } | { readonly ok: false; readonly problem: ObservationProblem };

function canonicalJson(raw: string | undefined): Canonical {
  if (raw === undefined) return { ok: false, problem: 'absent' };
  const parsed = parseObservationJson(raw);
  return parsed.ok ? { ok: true, json: canonicalValue(parsed.value) } : parsed;
}

const EXPECTED_NEEDS: Readonly<Record<ObservationProblem, string>> = {
  absent: 'SVEGA_EXPECTED_JSON to be set',
  syntax: 'valid JSON in SVEGA_EXPECTED_JSON',
  number: 'exactly comparable numbers in SVEGA_EXPECTED_JSON',
};

const BEFORE_NEEDS: Readonly<Record<ObservationProblem | 'equal', string>> = {
  absent: 'SVEGA_BEFORE_JSON to be set',
  syntax: 'valid JSON in SVEGA_BEFORE_JSON',
  number: 'exactly comparable numbers in SVEGA_BEFORE_JSON',
  equal: 'SVEGA_BEFORE_JSON to differ from SVEGA_EXPECTED_JSON',
};

export interface FeaturePlanProblem {
  readonly detail: string;
  readonly need: string;
}

function gap(detail: string, need: string): FeaturePlanProblem {
  return { detail, need };
}

export function planFeature(entry: Entry, options: FeaturePlanOptions): PlannedFeature | string {
  const planned = diagnoseFeaturePlan(entry, options);
  return 'detail' in planned ? planned.detail : planned;
}

export function diagnoseFeaturePlan(entry: Entry, options: FeaturePlanOptions): PlannedFeature | FeaturePlanProblem {
  const { id, driverId, scenario } = entry;
  if (!isText(id) || !isText(driverId) || (scenario !== undefined && !isText(scenario))) {
    return gap(`Feature "${id}" has a blank id, driver id, or scenario.`, 'a nonblank feature id, driver id and scenario');
  }
  if (!options.isTrusted(entry.origin)) return gap(`Feature ${id} comes from a pack that is not trusted.`, 'a trusted feature');
  const [driver, ...others] = options.drivers.filter((candidate) => candidate.id === driverId);
  if (driver === undefined || others.length > 0) {
    return gap(`Feature ${id} needs exactly one driver named ${driverId}.`, driver === undefined
      ? 'a matching driver, but none exists'
      : 'only one matching driver, but several exist');
  }
  if (!options.isTrusted(driver.origin)) return gap(`Driver ${driverId} is not trusted.`, 'a trusted driver');
  const parsedExpected = canonicalJson(driver.envTemplate?.['SVEGA_EXPECTED_JSON']);
  if (!parsedExpected.ok) {
    return gap(parsedExpected.problem === 'number'
      ? `Driver ${driverId} expected JSON ${INEXACT_NUMBER}`
      : `Driver ${driverId} has no valid expected JSON.`, EXPECTED_NEEDS[parsedExpected.problem]);
  }
  const expected = parsedExpected.json;
  const requirement: FeatureRequirement = {
    featureId: id, driverId, expected, command: driver.exercise, ...(scenario === undefined ? {} : { scenario }),
  };
  const approved = driver.envTemplate?.['SVEGA_BEFORE_JSON'];
  if (!options.bug && approved === undefined) return { entry, driver, requirement };
  const before = canonicalJson(approved);
  if (!before.ok && before.problem === 'number') {
    return gap(`Driver ${driverId} before observation ${INEXACT_NUMBER}`, BEFORE_NEEDS.number);
  }
  if (!before.ok || before.json === expected) {
    return gap(`Driver ${driverId} has no approved before observation that differs from the expected value.`,
      BEFORE_NEEDS[before.ok ? 'equal' : before.problem]);
  }
  if (scenario === undefined) {
    return gap(`Feature ${id} needs a named scenario for its before-run.`, 'a named scenario for its before-run');
  }
  return { entry, driver, requirement: { ...requirement, bug: { failureReason: before.json } } };
}
