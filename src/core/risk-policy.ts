import type { GateLooseningFinding } from '../types.js';
import { matchesEvidencePath, matchesPolicyPattern } from './policy-pack.js';

export type LandingRiskTier = 'low' | 'medium' | 'high';
export type LandingRiskDecision = 'auto-merge' | 'human-review' | 'block';

export interface LandingRiskInput {
  readonly changedFiles: readonly string[];
  readonly addedLines: number;
  readonly deletedLines: number;
  readonly testsChanged: boolean;
  readonly lockfileChanged: boolean;
  readonly protectedPathHits: readonly string[];
  readonly gateLoosening: readonly GateLooseningFinding[];
  readonly maxAutoMergeFiles?: number;
  readonly maxAutoMergeLines?: number;
  readonly safeDocPatterns?: readonly string[];
}

export interface LandingRiskVerdict {
  readonly tier: LandingRiskTier;
  readonly decision: LandingRiskDecision;
  readonly reasons: readonly string[];
}

const defaultSafeDocPatterns: readonly string[] = ['README.md', 'README.*.md', 'CHANGELOG.md', 'docs/**/*.md'];
const defaultMaxAutoMergeFiles = 10;
const defaultMaxAutoMergeLines = 300;

export function isDocumentationOnly(changedFiles: readonly string[]): boolean {
  return changedFiles.length > 0 && changedFiles.every((file) =>
    !file.includes('\\')
    && file.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
    && defaultSafeDocPatterns.some((pattern) => matchesEvidencePath(pattern, file)),
  );
}

interface RiskTrigger {
  readonly applies: boolean;
  readonly tier: 'medium' | 'high';
  readonly decision: 'human-review' | 'block';
  readonly reason: string;
}

function assertLineCount(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer, received ${value}`);
  }
}

export function evaluateLandingRisk(input: LandingRiskInput): LandingRiskVerdict {
  assertLineCount('addedLines', input.addedLines);
  assertLineCount('deletedLines', input.deletedLines);

  const maxFiles = input.maxAutoMergeFiles ?? defaultMaxAutoMergeFiles;
  const maxLines = input.maxAutoMergeLines ?? defaultMaxAutoMergeLines;
  const safeDocPatterns = input.safeDocPatterns ?? defaultSafeDocPatterns;
  const fileCount = input.changedFiles.length;
  const lineCount = input.addedLines + input.deletedLines;
  const allSafeDocs = input.changedFiles.every((file) =>
    safeDocPatterns.some((pattern) => matchesPolicyPattern(pattern, file)),
  );

  const triggers: readonly RiskTrigger[] = [
    {
      applies: input.gateLoosening.length > 0,
      tier: 'high',
      decision: 'block',
      reason: `gate loosening detected: ${input.gateLoosening.map(({ kind, file }) => `${kind} in ${file}`).join(', ')}`,
    },
    {
      applies: fileCount === 0,
      tier: 'medium',
      decision: 'human-review',
      reason: 'empty diff',
    },
    {
      applies: input.protectedPathHits.length > 0,
      tier: 'high',
      decision: 'human-review',
      reason: `protected paths changed: ${input.protectedPathHits.join(', ')}`,
    },
    {
      applies: input.lockfileChanged,
      tier: 'medium',
      decision: 'human-review',
      reason: 'lockfile changed',
    },
    {
      applies: fileCount > maxFiles,
      tier: 'medium',
      decision: 'human-review',
      reason: `${fileCount} changed files exceed the auto-merge limit of ${maxFiles}`,
    },
    {
      applies: lineCount > maxLines,
      tier: 'medium',
      decision: 'human-review',
      reason: `${lineCount} changed lines exceed the auto-merge limit of ${maxLines}`,
    },
    {
      applies: !allSafeDocs && !input.testsChanged,
      tier: 'medium',
      decision: 'human-review',
      reason: 'non-doc change without test changes',
    },
  ];
  const applied = triggers.filter((trigger) => trigger.applies);

  if (applied.length === 0) {
    return { tier: 'low', decision: 'auto-merge', reasons: ['change is within auto-merge limits'] };
  }
  return {
    tier: applied.some((trigger) => trigger.tier === 'high') ? 'high' : 'medium',
    decision: applied.some((trigger) => trigger.decision === 'block') ? 'block' : 'human-review',
    reasons: applied.map((trigger) => trigger.reason),
  };
}
