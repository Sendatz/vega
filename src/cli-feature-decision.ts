import { join } from 'node:path';
import type { UnattendedDeployment } from './cli-feature-settings.js';
import { listAutomationHolds } from './core/automation-hold.js';
import type { LandingRiskVerdict } from './core/risk-policy.js';
import { decideUnattended, type UnattendedDecision } from './core/unattended.js';
import type { VerifiedCandidateResult } from './runners/candidate-evaluation.js';

export function automationHoldDir(evidenceDir: string): string {
  return join(evidenceDir, 'automation');
}

export async function decideReviewedCandidate({ deployment, holdDir, risk, verification }: {
  readonly deployment: UnattendedDeployment;
  readonly holdDir: string;
  readonly risk: LandingRiskVerdict;
  readonly verification: VerifiedCandidateResult;
}): Promise<UnattendedDecision> {
  const holds = await listAutomationHolds(holdDir);
  return decideUnattended({
    risk,
    verified: verification.valid,
    requiredFeatures: verification.requiredFeatures,
    coveredFeatures: verification.coveredFeatures,
    uncoveredPaths: verification.uncoveredPaths,
    allowedFeatures: deployment.features,
    heldFeatures: [...new Set(holds.map(({ featureId }) => featureId))],
    candidateTreeSha: verification.candidateTreeSha,
    samplePercent: deployment.auditPercent,
  });
}
