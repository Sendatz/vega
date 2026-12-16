import { planCandidateFeatures, type CandidatePlan, type CandidatePlanOptions } from '../core/candidate-plan.js';
import { withCandidate, type Candidate, type CandidateInput } from './candidate.js';
import { changedPathsWithPreviousNames } from './feature-paths.js';

export interface VerifiedCandidateOptions extends CandidateInput, CandidatePlanOptions {}

export interface CandidateOutcome {
  readonly reasons: readonly string[];
  readonly receiptPath?: string;
}

export interface VerifiedCandidateResult extends CandidateOutcome {
  readonly valid: boolean;
  readonly candidateTreeSha: string;
  readonly requiredFeatures: readonly string[];
  readonly coveredFeatures: readonly string[];
  readonly uncoveredPaths: readonly string[];
}

export async function evaluateCandidate(
  options: VerifiedCandidateOptions,
  use: (candidate: Candidate, plan: CandidatePlan) => Promise<CandidateOutcome>,
  errorMode: 'report' | 'throw' = 'report',
): Promise<VerifiedCandidateResult> {
  let candidateTreeSha = '';
  let plan: CandidatePlan = { features: [], requiredFeatures: [], uncoveredPaths: [], reasons: [] };
  let outcome: CandidateOutcome;
  try {
    outcome = await withCandidate(options, async (candidate) => {
      candidateTreeSha = candidate.candidateTreeSha;
      const { repoRoot, trunkSha, candidateSha, baseSha, headSha } = candidate;
      const [checkout, reviewed] = await Promise.all([
        changedPathsWithPreviousNames(repoRoot, trunkSha, candidateSha),
        changedPathsWithPreviousNames(repoRoot, baseSha, headSha),
      ]);
      plan = planCandidateFeatures(checkout, reviewed, options);
      return plan.reasons.length > 0 ? { reasons: plan.reasons } : use(candidate, plan);
    });
  } catch (error) {
    if (errorMode === 'throw') throw error;
    outcome = { reasons: [error instanceof Error ? error.message : String(error)] };
  }
  const valid = outcome.reasons.length === 0;
  const { requiredFeatures, uncoveredPaths } = plan;
  return {
    valid, reasons: outcome.reasons, candidateTreeSha, requiredFeatures, uncoveredPaths,
    coveredFeatures: valid ? requiredFeatures : [],
    ...(valid && outcome.receiptPath !== undefined ? { receiptPath: outcome.receiptPath } : {}),
  };
}
