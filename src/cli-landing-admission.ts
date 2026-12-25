import { prepareLandingConfirmation } from './cli-landing-confirmation.js';
import {
  executeReviewedLanding,
  executeSafeLanding,
  mergeCommitBlockedReason,
  type CandidateConfirmation,
  type EvaluatedTrunkImpact,
  type LocalStateCheck,
  type SafeLandingInput,
  type SafeLandingResult,
} from './core/landing.js';
import type { RequiredCheckList } from './core/required-ci.js';
import type { LandingRiskVerdict } from './core/risk-policy.js';

export interface CliLandingInput extends SafeLandingInput {
  readonly mergeQueue: boolean;
  readonly riskAutoOnly: boolean;
  readonly action: 'check' | 'merge';
  readonly env: NodeJS.ProcessEnv;
  readonly readCandidate: Parameters<typeof prepareLandingConfirmation>[0]['readCandidate'];
  readonly budgetCurrent?: LocalStateCheck;
}

export interface CliLandingOutcome {
  readonly impact: EvaluatedTrunkImpact;
  readonly result?: SafeLandingResult;
}

const invalidInputReason = 'Landing admission requires boolean mergeQueue and riskAutoOnly flags and a check or merge action.';
const stackReason = 'Unattended landing does not support stack mode.';
const nonMergeReason = 'Unattended landing requires merge impact.';
const pinsReason = 'Unattended landing requires evaluated head and trunk commit SHAs.';
const riskReason = 'Risk-tiered unattended landing requires a low risk auto-merge verdict.';
const confirmationReason = 'Unattended landing requires a reviewed candidate for the evaluated head and trunk.';

function isFullOid(value: unknown): value is string {
  return typeof value === 'string' && (value.length === 40 || value.length === 64)
    && /^[0-9a-f]+$/.test(value) && !/^0+$/.test(value);
}

function evaluatedPins(impact: EvaluatedTrunkImpact): { readonly head: string; readonly trunk: string } | undefined {
  const refs = impact.evaluatedRefs;
  if (refs === undefined || !isFullOid(refs.head) || !isFullOid(refs.trunk) || refs.head.length !== refs.trunk.length) return undefined;
  return { head: refs.head, trunk: refs.trunk };
}

function snapshotImpact(impact: EvaluatedTrunkImpact): EvaluatedTrunkImpact {
  const refs = impact.evaluatedRefs;
  return {
    action: impact.action,
    reasons: [...impact.reasons],
    overlappingFiles: [...impact.overlappingFiles],
    lockfileChangedOnBoth: impact.lockfileChangedOnBoth,
    callerFilesChanged: [...impact.callerFilesChanged],
    carriedByPatchId: impact.carriedByPatchId,
    ...(refs === undefined ? {} : { evaluatedRefs: { head: refs.head, trunk: refs.trunk } }),
  };
}

function snapshotRisk(riskVerdict: LandingRiskVerdict | undefined): LandingRiskVerdict | undefined {
  return riskVerdict === undefined
    ? undefined
    : { tier: riskVerdict.tier, decision: riskVerdict.decision, reasons: [...riskVerdict.reasons] };
}

function snapshotRequiredChecks(requiredChecks: RequiredCheckList | undefined): RequiredCheckList | undefined {
  if (requiredChecks === undefined) return undefined;
  if (requiredChecks.kind === 'names') {
    return { kind: 'names', names: [...requiredChecks.names] as [string, ...string[]] };
  }
  if (requiredChecks.kind === 'none') return { kind: 'none' };
  return { kind: 'unreadable', reason: requiredChecks.reason };
}

function blockedImpact(impact: EvaluatedTrunkImpact, reason: string): EvaluatedTrunkImpact {
  const reasons = [...impact.reasons, reason];
  if (impact.action !== 'merge') return { ...impact, reasons };
  return { ...impact, action: 'blocked-no-verdict', reasons };
}

function blockedOutcome(impact: EvaluatedTrunkImpact, reason: string, includeResult: boolean): CliLandingOutcome {
  const blocked = blockedImpact(impact, reason);
  if (!includeResult) return { impact: blocked };
  return { impact: blocked, result: { status: 'blocked', reason: blocked.reasons.join(' ') } };
}

function landingInput({
  repoRoot, prNumber, mode, impact, executor, dryRun, mergeQueue, mergeCommit, riskAutoOnly, riskVerdict, requiredChecks, claimAttempt,
}: SafeLandingInput): SafeLandingInput {
  return {
    repoRoot,
    prNumber,
    mode,
    impact,
    ...(executor === undefined ? {} : { executor }),
    ...(dryRun === undefined ? {} : { dryRun }),
    ...(mergeQueue === undefined ? {} : { mergeQueue }),
    ...(mergeCommit === undefined ? {} : { mergeCommit }),
    ...(riskAutoOnly === undefined ? {} : { riskAutoOnly }),
    ...(riskVerdict === undefined ? {} : { riskVerdict }),
    ...(requiredChecks === undefined ? {} : { requiredChecks }),
    ...(claimAttempt === undefined ? {} : { claimAttempt }),
  };
}

export async function runCliLanding(input: CliLandingInput): Promise<CliLandingOutcome> {
  const {
    repoRoot, prNumber, mode, impact, executor, dryRun, mergeQueue, mergeCommit, riskAutoOnly, riskVerdict, requiredChecks,
    action, env, readCandidate, budgetCurrent, claimAttempt,
  } = input;
  const includeResult = action !== 'check';

  if (typeof mergeQueue !== 'boolean' || typeof riskAutoOnly !== 'boolean' || (action !== 'check' && action !== 'merge')) {
    return blockedOutcome(snapshotImpact(impact), invalidInputReason, includeResult);
  }

  if (mergeCommit && (mode === 'stack' || mergeQueue || riskAutoOnly)) {
    return blockedOutcome(snapshotImpact(impact), mergeCommitBlockedReason, includeResult);
  }

  if (!mergeQueue && !riskAutoOnly) {
    if (action === 'check') return { impact };
    const result = await executeSafeLanding(landingInput({
      repoRoot, prNumber, mode, impact,
      ...(executor === undefined ? {} : { executor }),
      ...(dryRun === undefined ? {} : { dryRun }),
      mergeQueue,
      ...(mergeCommit === undefined ? {} : { mergeCommit }),
      riskAutoOnly,
      ...(riskVerdict === undefined ? {} : { riskVerdict }),
      ...(requiredChecks === undefined ? {} : { requiredChecks }),
      ...(claimAttempt === undefined ? {} : { claimAttempt }),
    }), budgetCurrent);
    return { impact, result };
  }

  const stableImpact = snapshotImpact(impact);
  const stableRisk = snapshotRisk(riskVerdict);
  const stableRequiredChecks = snapshotRequiredChecks(requiredChecks);

  if (mode === 'stack') return blockedOutcome(stableImpact, stackReason, includeResult);
  if (stableImpact.action !== 'merge') return blockedOutcome(stableImpact, nonMergeReason, includeResult);
  const pins = evaluatedPins(stableImpact);
  if (pins === undefined) return blockedOutcome(stableImpact, pinsReason, includeResult);
  if (riskAutoOnly && (stableRisk === undefined || stableRisk.tier !== 'low' || stableRisk.decision !== 'auto-merge')) {
    const reason = stableRisk === undefined ? riskReason
      : `Risk policy (${stableRisk.tier}/${stableRisk.decision}) blocked auto-merge: ${stableRisk.reasons.join('; ')}`;
    const blocked = blockedImpact(stableImpact, reason);
    return includeResult ? { impact: blocked, result: { status: 'blocked', reason } } : { impact: blocked };
  }

  const reviewedInput = landingInput({
    repoRoot,
    prNumber,
    mode,
    impact: stableImpact,
    ...(executor === undefined ? {} : { executor }),
    ...(dryRun === undefined ? {} : { dryRun }),
    mergeQueue,
    riskAutoOnly,
    ...(stableRisk === undefined ? {} : { riskVerdict: stableRisk }),
    ...(stableRequiredChecks === undefined ? {} : { requiredChecks: stableRequiredChecks }),
    ...(claimAttempt === undefined ? {} : { claimAttempt }),
  });

  let confirm: CandidateConfirmation;
  try {
    confirm = await prepareLandingConfirmation({
      repoRoot,
      prNumber,
      headSha: pins.head,
      trunkSha: pins.trunk,
      mergeQueue,
      env,
      readCandidate,
    });
  } catch {
    return blockedOutcome(stableImpact, confirmationReason, includeResult);
  }

  if (action === 'check') return { impact: stableImpact };

  let confirmationRefused = false;
  const observedConfirm: CandidateConfirmation = async target => {
    try {
      const approved = await confirm(target);
      if (approved !== true) confirmationRefused = true;
      return approved;
    } catch (error) {
      confirmationRefused = true;
      throw error;
    }
  };

  let result: SafeLandingResult;
  try {
    result = await executeReviewedLanding(reviewedInput, observedConfirm,
      () => observedConfirm({ prNumber, headSha: pins.head, trunkSha: pins.trunk, mergeQueue }));
  } catch {
    return blockedOutcome(stableImpact, confirmationReason, true);
  }
  if (confirmationRefused && result.status === 'blocked') {
    return { impact: blockedImpact(stableImpact, confirmationReason), result };
  }
  return { impact: stableImpact, result };
}
