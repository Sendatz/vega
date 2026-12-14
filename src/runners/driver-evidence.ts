import type { FeatureMapEntry } from '../types.js';
import type { FeatureDriverArtifact } from './feature-driver-types.js';
import type { FeatureDriverStep } from './service-outcome.js';

export interface FeatureDriverSteps {
  readonly start?: FeatureDriverStep;
  readonly diagnose?: FeatureDriverStep;
  readonly exercise?: FeatureDriverStep;
  readonly teardown?: FeatureDriverStep;
}

export interface FeatureDriverEvidence {
  readonly featureId: string;
  readonly required: boolean;
  readonly scenario?: string;
  readonly driverId: string;
  readonly status: 'pass' | 'fail' | 'blocked';
  readonly reasons: readonly string[];
  readonly expected?: unknown;
  readonly observed?: unknown;
  readonly workdir?: string;
  readonly port?: number;
  readonly steps: FeatureDriverSteps;
  readonly artifacts: readonly FeatureDriverArtifact[];
  readonly reproduced?: true;
}

export interface FeatureDriverReport {
  readonly status: 'pass' | 'fail' | 'none';
  readonly baseSha: string;
  readonly headSha: string;
  readonly runDir?: string;
  readonly changedPaths: readonly string[];
  readonly uncoveredPaths: readonly string[];
  readonly requiredFeatureIds: readonly string[];
  readonly features: readonly FeatureDriverEvidence[];
}

export type MutableSteps = { -readonly [K in keyof FeatureDriverSteps]: FeatureDriverSteps[K] };

export function evidenceOf(entry: FeatureMapEntry, fields: Omit<FeatureDriverEvidence, 'featureId' | 'required' | 'scenario' | 'driverId'>): FeatureDriverEvidence {
  return {
    featureId: entry.id,
    required: entry.required === true,
    ...(entry.scenario === undefined ? {} : { scenario: entry.scenario }),
    driverId: entry.driverId,
    ...fields,
  };
}

export function blocked(entry: FeatureMapEntry, reason: string): FeatureDriverEvidence {
  return evidenceOf(entry, { status: 'blocked', reasons: [reason], steps: {}, artifacts: [] });
}
