import type { FeatureReviewInput } from './cli-feature-current.js';
import { currentFeatureReview } from './cli-feature-current.js';
import { candidateVerdict } from './core/candidate-verdict.js';
import { decideReviewedCandidate } from './cli-feature-decision.js';
import { assertReviewedFeaturePatch, type ReviewedFeaturePatch } from './cli-feature-patch.js';
import { verifierCredentials } from './cli-feature-reviewer.js';
import { unattendedDeployment, unattendedDigest, type UnattendedDeployment } from './cli-feature-settings.js';
import { listAutomationHolds, readAutomationHoldSnapshot } from './core/automation-hold.js';
import { budgetRecoveryDigest, recoveryPolicyDigest } from './core/recovery-policy.js';
import { computeConfigHash } from './core/trust.js';
import { assessPatchRisk } from './cli-patch-risk.js';
import { createHash } from 'node:crypto';
import type { ResolvedPolicySet, VerdictRecord } from './types.js';
import { testedTreeChanged } from './runners/feature-tree-state.js';
import { checkCandidateTestBudget, issueCandidateTestBudget } from './runners/test-budget-candidate.js';
import { checkVerifiedCandidate, issueVerifiedCandidate, type VerifiedCandidateOptions, type VerifiedCandidateResult } from './runners/verified-candidate.js';

export type IssueRequest = FeatureReviewInput & { readonly cacheRoot: string; readonly trunkSha: string; readonly holdDir: string };

export type TestBudgetCandidatePolicy = Pick<ResolvedPolicySet, 'policyPreset' | 'testBudget' | 'tests'>;

export type FeaturePatch = ReviewedFeaturePatch
  & Pick<VerifiedCandidateOptions, 'featureMap' | 'drivers' | 'isTrusted'>
  & { readonly budgetPolicy?: TestBudgetCandidatePolicy };

export type ReviewedCandidateOutcome = VerifiedCandidateResult & {
  readonly testBudgetReceiptPath?: string;
  readonly testBudgetDigest?: string;
};

function budgetOnlyDeployment(env: NodeJS.ProcessEnv, roster: readonly string[]): UnattendedDeployment {
  const percent = env.SVEGA_AUDIT_PERCENT ?? '0';
  if (!/^[0-9]{1,3}$/.test(percent) || Number(percent) > 100) {
    throw new Error('SVEGA_AUDIT_PERCENT must be an integer from 0 to 100.');
  }
  return { features: [], auditPercent: Number(percent), roster: [...roster].sort() };
}

async function prepareReviewedCandidate<TPatch extends FeaturePatch>(
  input: IssueRequest,
  loadPatch: (record: VerdictRecord) => Promise<TPatch>,
): Promise<{
  readonly deployment: UnattendedDeployment;
  readonly options: VerifiedCandidateOptions;
  readonly patch: TPatch;
  readonly budgetOnly: boolean;
  readonly recoveryDigest: string | undefined;
}> {
  const credentials = verifierCredentials(input.env);
  const hasExplicitFeaturesEnv = input.env.SVEGA_UNATTENDED_FEATURES !== undefined;
  const earlyDeployment = hasExplicitFeaturesEnv ? unattendedDeployment(input.env, credentials.roster) : undefined;
  const snapshot = await readAutomationHoldSnapshot(input.holdDir);
  const review = await currentFeatureReview(input);
  const patch = await loadPatch(review.record);
  const budgetOnly = patch.featureMap.length === 0 && patch.budgetPolicy?.testBudget !== undefined;
  const deployment = earlyDeployment ?? (budgetOnly
    ? budgetOnlyDeployment(input.env, credentials.roster)
    : unattendedDeployment(input.env, credentials.roster));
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
  return { deployment, options, patch, budgetOnly, recoveryDigest: budgetRecoveryDigest(snapshot.resolved) };
}

export async function issueReviewedCandidate(
  input: IssueRequest,
  loadPatch: (record: VerdictRecord) => Promise<FeaturePatch>,
): Promise<ReviewedCandidateOutcome> {
  const prepared = await prepareReviewedCandidate(input, loadPatch);
  const { budgetPolicy } = prepared.patch;
  if (prepared.budgetOnly && budgetPolicy !== undefined) {
    const budgetRes = await issueCandidateTestBudget({
      ...(prepared.recoveryDigest === undefined ? {} : { recoveryDigest: prepared.recoveryDigest }),
      repoRoot: prepared.options.repoRoot,
      cacheRoot: prepared.options.cacheRoot,
      baseSha: prepared.options.baseSha,
      headSha: prepared.options.headSha,
      trunkSha: prepared.options.trunkSha,
      ownerId: prepared.options.ownerId,
      verifierId: prepared.options.verifierId,
      ...(prepared.options.signingKey === undefined ? {} : { signingKey: prepared.options.signingKey }),
      requireSignature: true,
      policy: budgetPolicy,
      isTrusted: prepared.patch.isTrusted,
      env: input.env,
    });
    return {
      valid: budgetRes.valid,
      reasons: budgetRes.reasons,
      candidateTreeSha: budgetRes.candidateTreeSha,
      requiredFeatures: [],
      coveredFeatures: [],
      uncoveredPaths: [],
      ...(budgetRes.receiptPath === undefined ? {} : { receiptPath: budgetRes.receiptPath, testBudgetReceiptPath: budgetRes.receiptPath }),
      ...(budgetRes.receipt === undefined ? {} : { testBudgetDigest: budgetRes.receipt.receiptDigest }),
    };
  }

  const featureResult = await issueVerifiedCandidate(prepared.options);
  if (budgetPolicy?.testBudget === undefined || !featureResult.valid) {
    return featureResult;
  }

  const budgetRes = await issueCandidateTestBudget({
    repoRoot: prepared.options.repoRoot,
    cacheRoot: prepared.options.cacheRoot,
    baseSha: prepared.options.baseSha,
    headSha: prepared.options.headSha,
    trunkSha: prepared.options.trunkSha,
    ownerId: prepared.options.ownerId,
    verifierId: prepared.options.verifierId,
    ...(prepared.options.signingKey === undefined ? {} : { signingKey: prepared.options.signingKey }),
    requireSignature: true,
    policy: budgetPolicy,
    isTrusted: prepared.patch.isTrusted,
    env: input.env,
  });
  if (!budgetRes.valid) {
    return {
      ...featureResult,
      valid: false,
      coveredFeatures: [],
      reasons: [...featureResult.reasons, ...budgetRes.reasons],
    };
  }
  return {
    ...featureResult,
    ...(budgetRes.receiptPath === undefined ? {} : { testBudgetReceiptPath: budgetRes.receiptPath }),
    ...(budgetRes.receipt === undefined ? {} : { testBudgetDigest: budgetRes.receipt.receiptDigest }),
  };
}

function decideBudgetOnlyEligibility(input: {
  readonly risk: Awaited<ReturnType<typeof assessPatchRisk>>;
  readonly verified: boolean;
  readonly heldFeatures: readonly string[];
  readonly candidateTreeSha: string;
  readonly samplePercent: number;
}): { readonly eligible: boolean; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  if (input.risk.tier !== 'low') reasons.push('risk-not-low');
  if (input.risk.decision !== 'auto-merge') reasons.push('risk-not-auto-merge');
  if (!input.verified) reasons.push('evidence-unverified');
  if (input.heldFeatures.includes('*')) reasons.push('feature-held');
  if (input.heldFeatures.includes('@release')) reasons.push('release-held');
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(input.candidateTreeSha) || /^0+$/.test(input.candidateTreeSha)) {
    reasons.push('invalid-tree-sha');
  }
  if (!Number.isInteger(input.samplePercent) || input.samplePercent < 0 || input.samplePercent > 100) {
    reasons.push('invalid-sample-percent');
  }
  if (reasons.length > 0) return { eligible: false, reasons };
  const bucket = createHash('sha256').update(JSON.stringify([input.candidateTreeSha.toLowerCase(), []])).digest().readUInt32BE(0) % 100;
  if (bucket < input.samplePercent) return { eligible: false, reasons: ['sampled-for-review'] };
  return { eligible: true, reasons: [] };
}

export async function checkReviewedCandidate(
  input: Omit<IssueRequest, 'caller'>,
  loadPatch: (record: VerdictRecord) => Promise<FeaturePatch & { readonly protectedPaths: ResolvedPolicySet['protectedPaths'] }>,
): Promise<ReviewedCandidateOutcome & {
  readonly risk: Awaited<ReturnType<typeof assessPatchRisk>>;
  readonly eligible: boolean;
  readonly confirmationDigest: string;
}> {
  const record = candidateVerdict(input.records, input.items, input.prNumber, input.headSha);
  if (record === undefined) throw new Error('No unambiguous current review candidate exists.');
  const prepared = await prepareReviewedCandidate({ ...input, caller: record.verifierId.trim() }, loadPatch);
  const { budgetPolicy } = prepared.patch;

  let verification: ReviewedCandidateOutcome;
  if (prepared.budgetOnly && budgetPolicy !== undefined) {
    const budgetCheck = await checkCandidateTestBudget({
      repoRoot: prepared.options.repoRoot,
      cacheRoot: prepared.options.cacheRoot,
      baseSha: prepared.options.baseSha,
      headSha: prepared.options.headSha,
      trunkSha: prepared.options.trunkSha,
      ownerId: prepared.options.ownerId,
      verifierId: prepared.options.verifierId,
      ...(prepared.options.signingKey === undefined ? {} : { signingKey: prepared.options.signingKey }),
      requireSignature: true,
      policy: budgetPolicy,
      isTrusted: prepared.patch.isTrusted,
      env: input.env,
    });
    const recoveryCurrent = budgetCheck.receipt?.recoveryDigest === prepared.recoveryDigest;
    verification = {
      valid: budgetCheck.valid && recoveryCurrent,
      reasons: budgetCheck.valid && !recoveryCurrent
        ? [
            'This budget receipt does not cover the resolved global and release holds. '
            + 'Its check started before a hold was resolved or came from svega pr verify-budget. '
            + `Run svega pr verify-features --pr ${input.prNumber} --by <reviewer> before an unattended landing.`,
          ]
        : budgetCheck.reasons,
      candidateTreeSha: budgetCheck.candidateTreeSha,
      requiredFeatures: [],
      coveredFeatures: [],
      uncoveredPaths: [],
      ...(budgetCheck.receiptPath === undefined ? {} : { receiptPath: budgetCheck.receiptPath, testBudgetReceiptPath: budgetCheck.receiptPath }),
      ...(budgetCheck.receipt === undefined ? {} : { testBudgetDigest: budgetCheck.receipt.receiptDigest }),
    };
  } else {
    const featureVerification = await checkVerifiedCandidate(prepared.options, 'throw');
    if (budgetPolicy?.testBudget !== undefined) {
      const budgetCheck = await checkCandidateTestBudget({
        repoRoot: prepared.options.repoRoot,
        cacheRoot: prepared.options.cacheRoot,
        baseSha: prepared.options.baseSha,
        headSha: prepared.options.headSha,
        trunkSha: prepared.options.trunkSha,
        ownerId: prepared.options.ownerId,
        verifierId: prepared.options.verifierId,
        ...(prepared.options.signingKey === undefined ? {} : { signingKey: prepared.options.signingKey }),
        requireSignature: true,
        policy: budgetPolicy,
        isTrusted: prepared.patch.isTrusted,
        env: input.env,
      });
      verification = budgetCheck.valid
        ? {
            ...featureVerification,
            ...(budgetCheck.receiptPath === undefined ? {} : { testBudgetReceiptPath: budgetCheck.receiptPath }),
            ...(budgetCheck.receipt === undefined ? {} : { testBudgetDigest: budgetCheck.receipt.receiptDigest }),
          }
        : {
            ...featureVerification,
            valid: false,
            coveredFeatures: [],
            reasons: [...featureVerification.reasons, ...budgetCheck.reasons],
          };
    } else {
      verification = featureVerification;
    }
  }

  const risk = await assessPatchRisk({
    worktreeRoot: input.repoRoot, baseSha: prepared.patch.baseSha, headSha: prepared.patch.headSha,
    gateLoosening: prepared.patch.gateLoosening, protectedPaths: prepared.patch.protectedPaths,
  });

  const decision = prepared.budgetOnly
    ? decideBudgetOnlyEligibility({
        risk,
        verified: verification.valid,
        heldFeatures: [...new Set((await listAutomationHolds(input.holdDir)).map(({ featureId }) => featureId))],
        candidateTreeSha: verification.candidateTreeSha,
        samplePercent: prepared.deployment.auditPercent,
      })
    : await decideReviewedCandidate({ deployment: prepared.deployment, holdDir: input.holdDir, risk, verification });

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
    holds: snapshot,
    ...(budgetPolicy?.testBudget === undefined ? {} : { testBudgetDigest: verification.testBudgetDigest ?? '' }),
  });
  return {
    ...verification,
    risk,
    eligible: decision.eligible,
    confirmationDigest,
    reasons: [...verification.reasons, ...decision.reasons],
  };
}
