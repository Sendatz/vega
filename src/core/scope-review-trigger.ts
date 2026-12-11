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
    'Return either `approve` (a coherent single-responsibility change) or `split` (bundled unrelated responsibilities, with a suggested split).',
  ].join('\n');
}

export function evaluateScopeReviewTrigger(input: ScopeReviewTriggerInput): ScopeReviewTriggerVerdict {
  const budget = evaluateTaskScope(input);
  if (budget.verdict === 'pass') return { action: 'pass', budget };
  if (budget.outOfScopeFiles.length > 0) return { action: 'block', budget };
  return { action: 'needs-ai-scope-review', budget, prompt: buildReviewPrompt(input, budget) };
}
