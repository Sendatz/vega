import { posix } from 'node:path';
import { matchesPolicyPattern } from './policy-pack.js';

interface TaskScopeInput {
  readonly changedFiles: readonly string[];
  readonly changedLineCount: number;
  readonly allowedPaths?: readonly string[];
  readonly forbiddenPaths?: readonly string[];
  readonly maxDiffLines?: number;
}

interface OutOfScopeFile {
  readonly file: string;
  readonly reason: 'not-allowed' | 'forbidden';
}

interface TaskScopeResult {
  readonly verdict: 'pass' | 'block';
  readonly outOfScopeFiles: readonly OutOfScopeFile[];
  readonly lineBudgetExceeded: boolean;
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
  const { changedFiles, changedLineCount, allowedPaths, forbiddenPaths = [], maxDiffLines } = input;
  if (!Number.isInteger(changedLineCount) || changedLineCount < 0) {
    throw new Error(`changedLineCount must be a non-negative integer, got ${changedLineCount}`);
  }
  if (maxDiffLines !== undefined && (!Number.isSafeInteger(maxDiffLines) || maxDiffLines <= 0)) {
    throw new Error(`maxDiffLines must be a positive safe integer, got ${maxDiffLines}`);
  }

  const outOfScopeFiles = [...new Set(changedFiles.map(canonicalFile))]
    .sort()
    .flatMap((file): OutOfScopeFile[] => {
      if (matchesAny(forbiddenPaths, file)) return [{ file, reason: 'forbidden' }];
      if (allowedPaths !== undefined && !matchesAny(allowedPaths, file)) return [{ file, reason: 'not-allowed' }];
      return [];
    });
  const lineBudgetExceeded = maxDiffLines !== undefined && changedLineCount > maxDiffLines;
  const reasons = outOfScopeFiles.map(({ file, reason }) => `${file}: ${reason}`);
  if (lineBudgetExceeded) reasons.push(`changed lines ${changedLineCount} exceed budget ${maxDiffLines}`);

  return {
    verdict: reasons.length > 0 ? 'block' : 'pass',
    outOfScopeFiles,
    lineBudgetExceeded,
    reasons,
  };
}
