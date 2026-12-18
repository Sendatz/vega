import type { FeatureReviewInput } from './cli-feature-current.js';
import { currentFeatureReview } from './cli-feature-current.js';
import { candidateVerdict } from './core/candidate-verdict.js';
import { decideReviewedCandidate } from './cli-feature-decision.js';
import { assertReviewedFeaturePatch, type ReviewedFeaturePatch } from './cli-feature-patch.js';
import { verifierCredentials } from './cli-feature-reviewer.js';
import { unattendedDeployment, unattendedDigest } from './cli-feature-settings.js';
import { readAutomationHoldSnapshot } from './core/automation-hold.js';
import { recoveryPolicyDigest } from './core/recovery-policy.js';
import { computeConfigHash } from './core/trust.js';
import { assessPatchRisk } from './cli-patch-risk.js';
import type { ResolvedPolicySet, VerdictRecord } from './types.js';
import { testedTreeChanged } from './runners/feature-tree-state.js';
import { checkVerifiedCandidate, issueVerifiedCandidate, type VerifiedCandidateOptions, type VerifiedCandidateResult } from './runners/verified-candidate.js';

export type IssueRequest = FeatureReviewInput & { readonly cacheRoot: string; readonly trunkSha: string; readonly holdDir: string };

export type FeaturePatch = ReviewedFeaturePatch & Pick<VerifiedCandidateOptions, 'featureMap' | 'drivers' | 'isTrusted'>;

async function prepareReviewedCandidate<TPatch extends FeaturePatch>(
  input: IssueRequest,
  loadPatch: (record: VerdictRecord) => Promise<TPatch>,
): Promise<{ readonly deployment: ReturnType<typeof unattendedDeployment>; readonly options: VerifiedCandidateOptions; readonly patch: TPatch }> {
  const credentials = verifierCredentials(input.env);
  const deployment = unattendedDeployment(input.env, credentials.roster);
  const snapshot = await readAutomationHoldSnapshot(input.holdDir);
  const review = await currentFeatureReview(input);
  const patch = await loadPatch(review.record);
  await assertReviewedFeaturePatch({
    repoRoot: input.repoRoot, headSha: input.headSha, trunkSha: input.trunkSha,
    record: review.record, rebasedCount: review.rebasedCount,
  }, patch, credentials);
  if (await testedTreeChanged(input.repoRoot, input.headSha)) {
    throw new Error('The repository root must remain a clean checkout at the expected head before candidate issuance.');
  }
  const options: VerifiedCandidateOptions = {
    repoRoot: input.repoRoot, cacheRoot: input.cacheRoot, baseSha: patch.baseSha,
    headSha: input.headSha, trunkSha: input.trunkSha,
    ownerId: review.record.ownerId, verifierId: review.record.verifierId, signingKey: credentials.signingKey,
    policyDigest: recoveryPolicyDigest(unattendedDigest(deployment, patch.policyHash), patch.featureMap.map((entry) => entry.id), snapshot.resolved),
    featureMap: patch.featureMap,
    drivers: patch.drivers, isTrusted: patch.isTrusted, bug: review.bug,
  };
  return { deployment, options, patch };
}

export async function issueReviewedCandidate(
  input: IssueRequest,
  loadPatch: (record: VerdictRecord) => Promise<FeaturePatch>,
): Promise<VerifiedCandidateResult> {
  const prepared = await prepareReviewedCandidate(input, loadPatch);
  return issueVerifiedCandidate(prepared.options);
}

export async function checkReviewedCandidate(
  input: Omit<IssueRequest, 'caller'>,
  loadPatch: (record: VerdictRecord) => Promise<FeaturePatch & { readonly protectedPaths: ResolvedPolicySet['protectedPaths'] }>,
): Promise<VerifiedCandidateResult & {
  readonly risk: Awaited<ReturnType<typeof assessPatchRisk>>;
  readonly eligible: boolean;
  readonly confirmationDigest: string;
}> {
  const record = candidateVerdict(input.records, input.items, input.prNumber, input.headSha);
  if (record === undefined) throw new Error('No unambiguous current review candidate exists.');
  const prepared = await prepareReviewedCandidate({ ...input, caller: record.verifierId.trim() }, loadPatch);
  const verification = await checkVerifiedCandidate(prepared.options, 'throw');
  const risk = await assessPatchRisk({
    worktreeRoot: input.repoRoot, baseSha: prepared.patch.baseSha, headSha: prepared.patch.headSha,
    gateLoosening: prepared.patch.gateLoosening, protectedPaths: prepared.patch.protectedPaths,
  });
  const decision = await decideReviewedCandidate({ deployment: prepared.deployment, holdDir: input.holdDir, risk, verification });
  const snapshot = await readAutomationHoldSnapshot(input.holdDir);
  const policyDigest = recoveryPolicyDigest(
    unattendedDigest(prepared.deployment, prepared.patch.policyHash),
    prepared.patch.featureMap.map((entry) => entry.id),
    snapshot.resolved,
  );
  if (policyDigest !== prepared.options.policyDigest) throw new Error('Automation hold state changed; recheck is required.');
  const confirmationDigest = computeConfigHash({
    prNumber: input.prNumber,
    baseSha: prepared.options.baseSha,
    headSha: prepared.options.headSha,
    trunkSha: prepared.options.trunkSha,
    candidateTreeSha: verification.candidateTreeSha,
    policyDigest: prepared.options.policyDigest,
    ownerId: prepared.options.ownerId,
    verifierId: prepared.options.verifierId,
    review: record,
  });
  return { ...verification, risk, eligible: decision.eligible, confirmationDigest,
    reasons: [...verification.reasons, ...decision.reasons] };
}
