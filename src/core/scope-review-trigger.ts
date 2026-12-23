import { evaluateTaskScope } from './scope-budget.js';

type ScopeBudgetInput = Parameters<typeof evaluateTaskScope>[0];
type ScopeBudgetResult = ReturnType<typeof evaluateTaskScope>;

export interface ScopeReviewTriggerInput extends ScopeBudgetInput {
  readonly taskId: string;
  readonly title: string;
  readonly expectedResult?: string;
}

export type ScopeReviewTriggerVerdict =
  | { readonly action: 'pass'; readonly budget: ScopeBudgetResult }
  | { readonly action: 'block'; readonly budget: ScopeBudgetResult }
  | { readonly action: 'needs-ai-scope-review'; readonly budget: ScopeBudgetResult; readonly prompt: string };

function buildReviewPrompt(input: ScopeReviewTriggerInput, budget: ScopeBudgetResult): string {
  return [
    'Independently review the scope of this over-budget task.',
    `Task ID: ${input.taskId}`,
    `Title: ${input.title}`,
    ...(input.expectedResult === undefined ? [] : [`Expected result: ${input.expectedResult}`]),
    'Violations:',
    ...budget.reasons.map((reason) => `- ${reason}`),
    'Changed files:',
    ...input.changedFiles.map((file) => `- ${file}`),
    'Default to `split` whenever this diff can be staged into smaller sequential slices (for example: pure domain or aggregation logic + unit tests first, then CLI/API/UI wiring + integration tests), even when all files serve one feature.',
    'Return either `approve` (only when the diff is an indivisible atomic change that cannot be staged into smaller verifiable slices without breaking existing contracts) or `split` (when it bundles multiple concerns or can be staged into smaller slices, with a suggested split).',
  ].join('\n');
}

export function evaluateScopeReviewTrigger(input: ScopeReviewTriggerInput): ScopeReviewTriggerVerdict {
  const budget = evaluateTaskScope(input);
  if (budget.verdict === 'pass') return { action: 'pass', budget };
  if (budget.outOfScopeFiles.length > 0 || budget.hardLineBudgetExceeded === true || budget.retryBudgetBlocked === true) {
    return { action: 'block', budget };
  }
  return { action: 'needs-ai-scope-review', budget, prompt: buildReviewPrompt(input, budget) };
}
