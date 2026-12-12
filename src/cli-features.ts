import { join } from 'node:path';
import { listAutomationHolds } from './core/automation-hold.js';
import type { LandingRiskVerdict } from './core/risk-policy.js';
import { computeConfigHash } from './core/trust.js';
import { decideUnattended, type UnattendedDecision } from './core/unattended.js';
import type { VerifiedCandidateOptions, VerifiedCandidateResult } from './runners/verified-candidate.js';

export type ReviewedCandidate = Omit<VerifiedCandidateOptions, 'signingKey' | 'policyDigest'> & {
  readonly prRef: string;
  readonly policyHash: string;
};

export interface VerifierCredentials {
  readonly signingKey: string;
  readonly roster: readonly string[];
}

export function parseNameList(raw: string | undefined, name: string): readonly string[] {
  if (raw === undefined) throw new Error(`${name} is required.`);
  const names = raw.split(',').map((entry) => entry.trim());
  if (names.includes('')) throw new Error(`${name} must not contain a blank entry.`);
  if (new Set(names).size !== names.length) throw new Error(`${name} must not contain a duplicate entry.`);
  return names;
}

export function verifierCredentials(env: NodeJS.ProcessEnv): VerifierCredentials {
  const signingKey = env.SVEGA_VERIFIER_SIGNING_KEY;
  if (signingKey === undefined || signingKey.trim() === '') throw new Error('SVEGA_VERIFIER_SIGNING_KEY is required.');
  return { signingKey, roster: parseNameList(env.SVEGA_AUTHORIZED_VERIFIERS, 'SVEGA_AUTHORIZED_VERIFIERS') };
}

export function assertReviewedVerifier(
  { roster }: VerifierCredentials, record: { readonly ownerId: string; readonly verifierId: string }, caller?: string,
): void {
  const verifier = caller ?? record.verifierId.trim();
  if (!roster.includes(verifier)) throw new Error(`${verifier} is not an authorized verifier.`);
  if (verifier.toLowerCase() === record.ownerId.trim().toLowerCase()) {
    throw new Error(`The verifier must be independent of the owner ${record.ownerId}.`);
  }
  if (verifier !== record.verifierId.trim()) {
    throw new Error(`${verifier} is not the recorded verifier ${record.verifierId}.`);
  }
}

export interface UnattendedDeployment {
  readonly features: readonly string[];
  readonly auditPercent: number;
  readonly roster: readonly string[];
}

export function unattendedDeployment(env: NodeJS.ProcessEnv, roster: readonly string[]): UnattendedDeployment {
  const features = parseNameList(env.SVEGA_UNATTENDED_FEATURES, 'SVEGA_UNATTENDED_FEATURES');
  const percent = env.SVEGA_AUDIT_PERCENT;
  if (percent === undefined || !/^\d{1,3}$/.test(percent) || Number(percent) > 100) {
    throw new Error('SVEGA_AUDIT_PERCENT must be an integer from 0 to 100.');
  }
  return { features: [...features].sort(), auditPercent: Number(percent), roster: [...roster].sort() };
}

export function unattendedDigest({ features, auditPercent, roster }: UnattendedDeployment, policyHash: string): string {
  return computeConfigHash({ features, auditPercent, roster, policyHash });
}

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
