import { join } from 'node:path';
import { listAutomationHolds } from './core/automation-hold.js';
import { execGit } from './core/git.js';
import { assessLandingRiskFromDiff, type LandingDiffFile } from './core/landing.js';
import { matchesProtectedPath } from './core/policy-pack.js';
import type { LandingRiskVerdict } from './core/risk-policy.js';
import { computeConfigHash } from './core/trust.js';
import { decideUnattended, type UnattendedDecision } from './core/unattended.js';
import type { VerifiedCandidateOptions, VerifiedCandidateResult } from './runners/verified-candidate.js';
import type { GateLooseningFinding, ResolvedPolicySet } from './types.js';

export type ReviewedCandidate = Omit<VerifiedCandidateOptions, 'signingKey' | 'policyDigest'> & {
  readonly prRef: string;
  readonly policyHash: string;
  readonly gateLoosening: readonly GateLooseningFinding[];
  readonly protectedPaths: ResolvedPolicySet['protectedPaths'];
  readonly holdDir: string;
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

export function assertExpectedSource(env: NodeJS.ProcessEnv, prNumber: number, checkedOutSha: string, reviewedSha: string): void {
  if (env.SVEGA_PR_NUMBER !== String(prNumber)) throw new Error(`SVEGA_PR_NUMBER must be the canonical number of PR ${prNumber}.`);
  const expected = env.SVEGA_PR_HEAD_SHA;
  if (expected === undefined || expected === '') throw new Error('SVEGA_PR_HEAD_SHA is required.');
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(expected) || /^0+$/.test(expected)) {
    throw new Error('SVEGA_PR_HEAD_SHA must be a full nonzero commit object ID.');
  }
  if (expected !== checkedOutSha) throw new Error('SVEGA_PR_HEAD_SHA does not match the checked out commit.');
  if (expected !== reviewedSha) throw new Error('SVEGA_PR_HEAD_SHA does not match the reviewed head.');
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

async function collectLandingDiffStats(worktreeRoot: string, baseSha: string, headSha: string) {
  const [nameStatus, numstat] = await Promise.all([
    execGit(worktreeRoot, ['diff', '--name-status', '-z', '-M', `${baseSha}..${headSha}`]),
    execGit(worktreeRoot, ['diff', '--numstat', '-z', '-M', `${baseSha}..${headSha}`]),
  ]);
  const files: LandingDiffFile[] = [];
  const fields = nameStatus.split('\0').values();
  const nextPath = (label: string): string => {
    const path = fields.next().value;
    if (path === undefined || path.length === 0) throw new Error(`${label} is required`);
    return path;
  };
  for (const code of fields) {
    if (code === '') continue;
    const path = nextPath('Changed path');
    if (code.startsWith('R')) {
      files.push({ path: nextPath('Renamed path'), previousPath: path, status: 'renamed' });
    } else {
      files.push({ path, status: code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified' });
    }
  }
  let addedLines = 0;
  let deletedLines = 0;
  const rows = numstat.split('\0').values();
  for (const row of rows) {
    if (row === '') continue;
    const [added, deleted, ...path] = row.split('\t');
    addedLines += added === '-' ? 0 : Number(added);
    deletedLines += deleted === '-' ? 0 : Number(deleted);
    if (path.join('\t') === '') {
      rows.next();
      rows.next();
    }
  }
  return { files, addedLines, deletedLines };
}

export async function assessPatchRisk({ worktreeRoot, baseSha, headSha, gateLoosening, protectedPaths }: {
  readonly worktreeRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly gateLoosening: readonly GateLooseningFinding[];
  readonly protectedPaths: ResolvedPolicySet['protectedPaths'];
}): Promise<LandingRiskVerdict> {
  const { files, addedLines, deletedLines } = await collectLandingDiffStats(worktreeRoot, baseSha, headSha);
  const protectedPathHits = files
    .flatMap(({ path, previousPath }) => previousPath === undefined ? [path] : [path, previousPath])
    .filter((path) => protectedPaths.some((rule) => matchesProtectedPath(rule, join(worktreeRoot, path), worktreeRoot)));
  return assessLandingRiskFromDiff({ changedFiles: files, addedLines, deletedLines, protectedPathHits, gateLoosening });
}
