import type { AutomationIncident } from './core/automation-hold.js';
import { planLandedHolds, type LandedChecks } from './core/post-merge-watch.js';
import { computeConfigHash } from './core/trust.js';
import type { Landing } from './cli-post-merge.js';
import type { LandedRecheck } from './runners/post-merge-recheck.js';

export interface LandedIncidentAssessment {
  readonly ci: LandedChecks;
  readonly release: LandedChecks;
  readonly features: LandedRecheck;
}

const MERGE_REVISION = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const POLICY_DIGEST = /^[a-f0-9]{64}$/;

function unresolvedDigest(revision: string): string {
  return computeConfigHash({ unresolvedPolicyAt: revision });
}

function fallbackIncident(revision: string): AutomationIncident {
  return { featureId: '*', revision, reason: 'missing-proof', policyDigest: unresolvedDigest(revision) };
}

function isUnscopedFailure(
  ci: LandedChecks, features: LandedRecheck,
  holds: ReturnType<typeof planLandedHolds>,
): boolean {
  return ci.status === 'failed' && features.unscoped &&
    holds.every(({ featureId }) => featureId === '*' || featureId === '@release') &&
    holds.some(({ featureId, reason }) => featureId === '*' && reason === 'ci');
}

export function landedIncidents(
  prNumber: number,
  landing: Landing,
  assessment?: LandedIncidentAssessment,
): readonly AutomationIncident[] {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error(`prNumber must be a positive safe integer, got ${prNumber}`);
  }
  if (landing.kind === 'open') return [];
  if (landing.kind === 'unknown') {
    const revision = '0'.repeat(40);
    return [{
      ...fallbackIncident(revision),
      policyDigest: computeConfigHash({ unresolvedPolicyAt: revision, prNumber }),
    }];
  }
  const { mergeCommitSha: revision, branch } = landing;
  if (!MERGE_REVISION.test(revision) || /^0+$/.test(revision)) {
    throw new Error(`Merged landing revision must be a lower-case nonzero 40 or 64 character SHA, got ${revision}`);
  }
  if (branch === undefined || branch.trim() === '' || assessment === undefined) return [fallbackIncident(revision)];

  const holds = planLandedHolds(assessment.ci, assessment.release, assessment.features);
  const policyDigest = assessment.features.policyDigest;
  if (policyDigest === undefined) {
    if (!isUnscopedFailure(assessment.ci, assessment.features, holds)) {
      throw new Error('A policy digest is required for passed, scoped, or attributed landed evidence.');
    }
    const fallbackDigest = unresolvedDigest(revision);
    return holds.map(({ featureId, reason }) => ({
      featureId, revision, reason, policyDigest: fallbackDigest,
    }));
  }
  if (!POLICY_DIGEST.test(policyDigest) || /^0+$/.test(policyDigest)) {
    throw new Error(`Landed policy digest must be a lower-case nonzero 64 character SHA-256, got ${policyDigest}`);
  }
  return holds.map(({ featureId, reason }) => ({ featureId, revision, reason, policyDigest }));
}
