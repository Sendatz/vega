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

const fullObjectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function decideUnattended(input: UnattendedInput): UnattendedDecision {
  const { risk, requiredFeatures, coveredFeatures, allowedFeatures, heldFeatures, samplePercent } = input;
  const featureLists = [requiredFeatures, coveredFeatures, allowedFeatures, heldFeatures];
  const checks: readonly (readonly [boolean, UnattendedReason])[] = [
    [risk.tier !== 'low', 'risk-not-low'],
    [risk.decision !== 'auto-merge', 'risk-not-auto-merge'],
    [!input.verified, 'evidence-unverified'],
    [requiredFeatures.length === 0, 'no-required-features'],
    [featureLists.some((ids) => ids.some((id) => id.trim() === '')), 'blank-feature-id'],
    [featureLists.some((ids) => new Set(ids).size !== ids.length), 'duplicate-feature-id'],
    [requiredFeatures.some((id) => id === '*' || !allowedFeatures.includes(id)), 'feature-not-allowed'],
    [heldFeatures.includes('*') || requiredFeatures.some((id) => heldFeatures.includes(id)), 'feature-held'],
    [requiredFeatures.some((id) => !coveredFeatures.includes(id)), 'feature-uncovered'],
    [input.uncoveredPaths.length > 0, 'path-uncovered'],
    [!fullObjectId.test(input.candidateTreeSha), 'invalid-tree-sha'],
    [!Number.isInteger(samplePercent) || samplePercent < 0 || samplePercent > 100, 'invalid-sample-percent'],
  ];
  const reasons = checks.filter(([denied]) => denied).map(([, reason]) => reason);
  if (reasons.length > 0) return { eligible: false, reasons };

  const seed = JSON.stringify([input.candidateTreeSha, [...requiredFeatures].sort()]);
  const bucket = createHash('sha256').update(seed).digest().readUInt32BE(0) % 100;
  if (bucket < samplePercent) return { eligible: false, reasons: ['sampled-for-review'] };
  return { eligible: true, reasons: [] };
}
