import type { LocalStateCheck } from './core/landing.js';
import {
  checkCandidateTestBudget, verifyStoredCandidateTestBudget, type CandidateTestBudgetOptions,
} from './runners/test-budget-candidate.js';

export type LandingBudget =
  | { readonly kind: 'blocked'; readonly reason: string; readonly receiptOnly: boolean }
  | { readonly kind: 'valid'; readonly budgetCurrent: LocalStateCheck };

export async function assessLandingBudget(options: CandidateTestBudgetOptions): Promise<LandingBudget> {
  const checked = await checkCandidateTestBudget(options);
  if (!checked.valid) {
    return {
      kind: 'blocked', receiptOnly: checked.candidateTreeSha !== '',
      reason: `Candidate test-budget receipt required: ${checked.reasons.join(' ')}`,
    };
  }
  return {
    kind: 'valid',
    budgetCurrent: async () => (await verifyStoredCandidateTestBudget(options, checked.candidateTreeSha)).valid,
  };
}
