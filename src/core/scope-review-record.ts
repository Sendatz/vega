import { evaluateTaskScope } from './scope-budget.js';

export interface ScopeReviewTarget {
  readonly baseSha: string;
  readonly headSha: string;
  readonly policyHash: string;
  readonly maxDiffLines: number;
}

export interface ScopeReviewRecord extends ScopeReviewTarget {
  readonly changedLineCount: number;
}

export function recordScopeReview(target: ScopeReviewTarget, changedLineCount: number): ScopeReviewRecord | undefined {
  const { lineBudgetExceeded } = evaluateTaskScope({
    changedFiles: [],
    changedLineCount,
    maxDiffLines: target.maxDiffLines,
  });
  if (!lineBudgetExceeded) return undefined;
  return {
    baseSha: target.baseSha,
    headSha: target.headSha,
    policyHash: target.policyHash,
    maxDiffLines: target.maxDiffLines,
    changedLineCount,
  };
}

export function scopeReviewApplies(record: ScopeReviewRecord, target: ScopeReviewTarget): boolean {
  return record.baseSha === target.baseSha
    && record.headSha === target.headSha
    && record.policyHash === target.policyHash
    && record.maxDiffLines === target.maxDiffLines;
}
