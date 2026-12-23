import { posix } from 'node:path';
import { matchesPolicyPattern } from './policy-pack.js';

export const DEFAULT_MAX_DIFF_LINES = 400;
export const DEFAULT_HARD_MAX_DIFF_LINES = 600;

interface TaskScopeInput {
  readonly changedFiles: readonly string[];
  readonly changedLineCount: number;
  readonly allowedPaths?: readonly string[];
  readonly forbiddenPaths?: readonly string[];
  readonly maxDiffLines?: number;
  readonly hardMaxDiffLines?: number;
  readonly failedVerdicts?: number;
}

interface OutOfScopeFile {
  readonly file: string;
  readonly reason: 'not-allowed' | 'forbidden';
}

interface TaskScopeResult {
  readonly verdict: 'pass' | 'block';
  readonly outOfScopeFiles: readonly OutOfScopeFile[];
  readonly lineBudgetExceeded: boolean;
  readonly hardLineBudgetExceeded?: true;
  readonly retryBudgetBlocked?: true;
  readonly reasons: readonly string[];
}

function canonicalFile(file: string): string {
  return posix.normalize(file.replaceAll('\\', '/')).replace(/^\.\//, '');
}

function matchesAny(patterns: readonly string[], file: string): boolean {
  return patterns.some((pattern) =>
    pattern === file
    || (pattern.endsWith('/') && file.startsWith(pattern))
    || matchesPolicyPattern(pattern, file));
}

export function evaluateTaskScope(input: TaskScopeInput): TaskScopeResult {
  const {
    changedFiles,
    changedLineCount,
    allowedPaths,
    forbiddenPaths = [],
    maxDiffLines,
    hardMaxDiffLines,
    failedVerdicts,
  } = input;
  if (!Number.isInteger(changedLineCount) || changedLineCount < 0) {
    throw new Error(`changedLineCount must be a non-negative integer, got ${changedLineCount}`);
  }
  if (maxDiffLines !== undefined && (!Number.isSafeInteger(maxDiffLines) || maxDiffLines <= 0)) {
    throw new Error(`maxDiffLines must be a positive safe integer, got ${maxDiffLines}`);
  }
  if (hardMaxDiffLines !== undefined && (!Number.isSafeInteger(hardMaxDiffLines) || hardMaxDiffLines <= 0)) {
    throw new Error(`hardMaxDiffLines must be a positive safe integer, got ${hardMaxDiffLines}`);
  }
  if (maxDiffLines !== undefined && hardMaxDiffLines !== undefined && hardMaxDiffLines < maxDiffLines) {
    throw new Error(`hardMaxDiffLines (${hardMaxDiffLines}) must be >= maxDiffLines (${maxDiffLines})`);
  }
  if (failedVerdicts !== undefined && (!Number.isSafeInteger(failedVerdicts) || failedVerdicts < 0)) {
    throw new Error(`failedVerdicts must be a non-negative safe integer, got ${failedVerdicts}`);
  }

  const outOfScopeFiles = [...new Set(changedFiles.map(canonicalFile))]
    .sort()
    .flatMap((file): OutOfScopeFile[] => {
      if (matchesAny(forbiddenPaths, file)) return [{ file, reason: 'forbidden' }];
      if (allowedPaths !== undefined && !matchesAny(allowedPaths, file)) return [{ file, reason: 'not-allowed' }];
      return [];
    });
  const hardLineBudgetExceeded = hardMaxDiffLines !== undefined && changedLineCount > hardMaxDiffLines;
  const lineBudgetExceeded = (maxDiffLines !== undefined && changedLineCount > maxDiffLines) || hardLineBudgetExceeded;
  const retryBudgetBlocked = !hardLineBudgetExceeded && lineBudgetExceeded && failedVerdicts !== undefined && failedVerdicts >= 2;
  const reasons = outOfScopeFiles.map(({ file, reason }) => `${file}: ${reason}`);
  if (hardLineBudgetExceeded) {
    reasons.push(`changed lines ${changedLineCount} exceed hard ceiling ${hardMaxDiffLines} (split required)`);
  } else if (retryBudgetBlocked) {
    reasons.push(`changed lines ${changedLineCount} exceed budget ${maxDiffLines} after ${failedVerdicts} failed reviews (split or narrow required)`);
  } else if (lineBudgetExceeded) {
    reasons.push(`changed lines ${changedLineCount} exceed budget ${maxDiffLines}`);
  }

  return {
    verdict: reasons.length > 0 ? 'block' : 'pass',
    outOfScopeFiles,
    lineBudgetExceeded,
    ...(hardLineBudgetExceeded ? { hardLineBudgetExceeded: true } : {}),
    ...(retryBudgetBlocked ? { retryBudgetBlocked: true } : {}),
    reasons,
  };
}
