import {
  assessLandedChecks, evaluatePostMergeWatch, hasFeatureRegression, summarizePostMergeCauses,
  type LandedChecks, type PostMergeCheckRun, type PostMergeJobEvidence, type PostMergeWatchInput, type PostMergeWatchVerdict,
} from './core/post-merge-watch.js';
import type { LandedRecheck } from './runners/post-merge-recheck.js';

export interface LandedResult {
  readonly verdict: PostMergeWatchVerdict;
  readonly ci: LandedChecks;
  readonly release: LandedChecks;
  readonly features: LandedRecheck;
  readonly problems: readonly string[];
  readonly healthy: boolean;
  readonly exitCode: 0 | 1 | 2;
}

function normalizedChecks(input: PostMergeWatchInput): readonly PostMergeCheckRun[] {
  const jobs: PostMergeJobEvidence[] = input.checks.map(({
    name, status, conclusion, attempt = 1, stepCount = null, allocationNotice = null,
  }) => ({ name, status, conclusion, attempt, stepCount, allocationNotice }));
  const expectedChecks = input.expectedChecks?.filter((name) => name.trim() !== '') ?? [];
  const releaseChecks = input.releaseChecks?.filter((name) => name.trim() !== '') ?? [];
  const names = [...new Set([...jobs.map(({ name }) => name), ...expectedChecks, ...releaseChecks])];
  const causes = summarizePostMergeCauses(jobs, names);
  return names.map((name) => {
    if (causes.failed.includes(name)) return { name, status: 'completed', conclusion: 'failure' };
    if (causes.pending.includes(name)) return { name, status: 'in_progress', conclusion: null };
    if (causes.unproven.includes(name) || causes.notAllocated.includes(name)) {
      return { name, status: 'completed', conclusion: 'unproven' };
    }
    return { name, status: 'completed', conclusion: 'success' };
  });
}

function safeProblems(problems: readonly string[]): readonly string[] {
  if (problems.length === 0) return [];
  const count = problems.length;
  return [`Check lookup incomplete (${count} problem${count === 1 ? '' : 's'})`];
}

export function landedSummaryText(
  { verdict, features, problems }: Pick<LandedResult, 'verdict' | 'features' | 'problems'>, holdsFollow: boolean,
): string {
  const lines = [verdict.summary, ...features.reasons, ...problems];
  return `${lines.join('\n')}${holdsFollow && lines.length > 1 ? '\n' : ''}`;
}

function restated(
  verdict: PostMergeWatchVerdict, status: 'pending' | 'investigate-feature', summary: string,
): PostMergeWatchVerdict {
  return { status, failedChecks: verdict.failedChecks, causes: verdict.causes, summary };
}

function withLandedEvidence(
  base: PostMergeWatchVerdict, subject: string, checksProven: boolean, features: LandedRecheck,
): PostMergeWatchVerdict {
  if (base.status !== 'healthy') return base;
  const missingFeatureProof = features.unproven.length > 0 || features.unscoped;
  if (checksProven && hasFeatureRegression(features)) {
    const missing = missingFeatureProof ? '. Some feature proof is also missing.' : '';
    return restated(base, 'investigate-feature', `${subject}: feature regression confirmed, investigate the feature${missing}`);
  }
  if (!checksProven || features.status === 'not-proven' || missingFeatureProof) {
    return restated(base, 'pending', 'Landed evidence is incomplete; waiting for CI, release, and feature proof');
  }
  return base;
}

export function assessLandedResult(
  input: PostMergeWatchInput, problems: readonly string[], features: LandedRecheck,
): LandedResult {
  const hasLookupProblems = problems.length > 0;
  const observedInput = hasLookupProblems ? { ...input, checks: [] } : input;
  const baseVerdict = evaluatePostMergeWatch(observedInput);
  const assessed = assessLandedChecks({ ...observedInput, checks: normalizedChecks(observedInput) });
  const { ci, release } = assessed;
  const checksProven = ci.status === 'passed' && (release.status === 'passed' || release.status === 'not-required');
  const verdict = hasLookupProblems
    ? restated(baseVerdict, 'pending', 'Check lookup is incomplete; waiting for complete check evidence')
    : withLandedEvidence(baseVerdict, `PR #${input.prNumber} on ${input.branch}`, checksProven, features);
  const failed = ci.status === 'failed' || release.status === 'failed' || hasFeatureRegression(features);
  const healthy = verdict.status === 'healthy' && checksProven
    && features.status === 'passed' && features.regressed.length === 0
    && features.unproven.length === 0 && !features.unscoped;
  const exitCode = healthy ? 0 : failed ? 1 : 2;
  return { verdict, ci, release, features, problems: safeProblems(problems), healthy, exitCode };
}
