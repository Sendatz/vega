import { createHash } from 'node:crypto';
import type { LandingRiskVerdict } from './risk-policy.js';

export type UnattendedReason =
  | 'risk-not-low'
  | 'risk-not-auto-merge'
  | 'evidence-unverified'
  | 'no-required-features'
  | 'blank-feature-id'
  | 'duplicate-feature-id'
  | 'feature-not-allowed'
  | 'feature-held'
  | 'release-held'
  | 'feature-uncovered'
  | 'path-uncovered'
  | 'invalid-tree-sha'
  | 'invalid-sample-percent'
  | 'sampled-for-review';

export interface UnattendedInput {
  readonly risk: LandingRiskVerdict;
  readonly verified: boolean;
  readonly requiredFeatures: readonly string[];
  readonly coveredFeatures: readonly string[];
  readonly uncoveredPaths: readonly string[];
  readonly allowedFeatures: readonly string[];
  readonly heldFeatures: readonly string[];
  readonly candidateTreeSha: string;
  readonly samplePercent: number;
}

export interface UnattendedDecision {
  readonly eligible: boolean;
  readonly reasons: readonly UnattendedReason[];
}

const fullObjectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const nullObjectId = /^0+$/;

const isObjectId = (id: unknown): id is string => typeof id === 'string' && fullObjectId.test(id) && !nullObjectId.test(id);

const isFeatureId = (id: unknown): id is string => typeof id === 'string' && id !== '' && id === id.trim();

const listEntries = (list: unknown): readonly unknown[] =>
  Array.isArray(list) ? Array.from<unknown>(list) : [undefined];

export function decideUnattended(input: UnattendedInput): UnattendedDecision {
  const { risk, uncoveredPaths, samplePercent } = input;
  const required = listEntries(input.requiredFeatures);
  const covered = listEntries(input.coveredFeatures);
  const allowed = listEntries(input.allowedFeatures);
  const held = listEntries(input.heldFeatures);
  const featureLists = [required, covered, allowed, held];
  const checks: readonly (readonly [boolean, UnattendedReason])[] = [
    [risk.tier !== 'low', 'risk-not-low'],
    [risk.decision !== 'auto-merge', 'risk-not-auto-merge'],
    [input.verified !== true, 'evidence-unverified'],
    [required.length === 0, 'no-required-features'],
    [featureLists.some((ids) => !ids.every(isFeatureId)), 'blank-feature-id'],
    [featureLists.map((ids) => ids.filter((id) => id !== undefined)).some((ids) => new Set(ids).size !== ids.length), 'duplicate-feature-id'],
    [required.some((id) => id === '*' || !allowed.includes(id)), 'feature-not-allowed'],
    [held.includes('*') || required.some((id) => held.includes(id)), 'feature-held'],
    [held.includes('@release'), 'release-held'],
    [required.some((id) => !covered.includes(id)), 'feature-uncovered'],
    [!Array.isArray(uncoveredPaths) || uncoveredPaths.length > 0, 'path-uncovered'],
    [!isObjectId(input.candidateTreeSha), 'invalid-tree-sha'],
    [!Number.isInteger(samplePercent) || samplePercent < 0 || samplePercent > 100, 'invalid-sample-percent'],
  ];
  const reasons = checks.filter(([denied]) => denied).map(([, reason]) => reason);
  if (reasons.length > 0) return { eligible: false, reasons };

  const seed = JSON.stringify([input.candidateTreeSha.toLowerCase(), [...input.requiredFeatures].sort()]);
  const bucket = createHash('sha256').update(seed).digest().readUInt32BE(0) % 100;
  if (bucket < samplePercent) return { eligible: false, reasons: ['sampled-for-review'] };
  return { eligible: true, reasons: [] };
}
