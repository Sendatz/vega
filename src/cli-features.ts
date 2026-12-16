import type { FeatureReviewInput } from './cli-feature-current.js';
import { currentFeatureReview } from './cli-feature-current.js';
import { assertReviewedFeaturePatch, type ReviewedFeaturePatch } from './cli-feature-patch.js';
import { verifierCredentials } from './cli-feature-reviewer.js';
import { unattendedDeployment, unattendedDigest } from './cli-feature-settings.js';
import type { VerdictRecord } from './types.js';
import { testedTreeChanged } from './runners/feature-tree-state.js';
import { issueVerifiedCandidate, type VerifiedCandidateOptions, type VerifiedCandidateResult } from './runners/verified-candidate.js';

export type IssueRequest = FeatureReviewInput & { readonly cacheRoot: string; readonly trunkSha: string };

export type FeaturePatch = ReviewedFeaturePatch & Pick<VerifiedCandidateOptions, 'featureMap' | 'drivers' | 'isTrusted'>;

export async function issueReviewedCandidate(
  input: IssueRequest,
  loadPatch: (record: VerdictRecord) => Promise<FeaturePatch>,
): Promise<VerifiedCandidateResult> {
  const credentials = verifierCredentials(input.env);
  const deployment = unattendedDeployment(input.env, credentials.roster);
  const review = await currentFeatureReview(input);
  const patch = await loadPatch(review.record);
  await assertReviewedFeaturePatch({
    repoRoot: input.repoRoot, headSha: input.headSha, trunkSha: input.trunkSha,
    record: review.record, rebasedCount: review.rebasedCount,
  }, patch, credentials);
  if (await testedTreeChanged(input.repoRoot, input.headSha)) {
    throw new Error('The repository root must remain a clean checkout at the expected head before candidate issuance.');
  }
  return issueVerifiedCandidate({
    repoRoot: input.repoRoot, cacheRoot: input.cacheRoot, baseSha: patch.baseSha,
    headSha: input.headSha, trunkSha: input.trunkSha,
    ownerId: review.record.ownerId, verifierId: review.record.verifierId, signingKey: credentials.signingKey,
    policyDigest: unattendedDigest(deployment, patch.policyHash), featureMap: patch.featureMap,
    drivers: patch.drivers, isTrusted: patch.isTrusted, bug: review.bug,
  });
}
