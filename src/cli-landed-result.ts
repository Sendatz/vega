import {
  assessLandedChecks, evaluatePostMergeWatch,
  type LandedChecks, type PostMergeWatchInput, type PostMergeWatchVerdict,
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

function markNotAllocatedAsUnproven(checks: LandedChecks, notAllocated: readonly string[]): LandedChecks {
  const allocated = new Set(notAllocated);
  if (allocated.size === 0) return checks;
  const failedChecks = checks.failedChecks.filter((name) => !allocated.has(name));
  const unprovenChecks = [...new Set([...checks.unprovenChecks, ...notAllocated])].sort();
  return {
    status: failedChecks.length > 0 ? 'failed' : 'not-proven',
    failedChecks,
    unprovenChecks,
  };
}

function pendingVerdict(verdict: PostMergeWatchVerdict, summary: string): PostMergeWatchVerdict {
  return { status: 'pending', failedChecks: verdict.failedChecks, causes: verdict.causes, summary };
}

export function assessLandedResult(
  input: PostMergeWatchInput, problems: readonly string[], features: LandedRecheck,
): LandedResult {
  const hasLookupProblems = problems.length > 0;
  const observedInput = hasLookupProblems ? { ...input, checks: [] } : input;
  const baseVerdict = evaluatePostMergeWatch(observedInput);
  const assessed = assessLandedChecks(observedInput);
  const ci = markNotAllocatedAsUnproven(assessed.ci, baseVerdict.causes.notAllocated);
  const release = markNotAllocatedAsUnproven(assessed.release, baseVerdict.causes.notAllocated);
  const verdict = hasLookupProblems
    ? pendingVerdict(baseVerdict, 'Check lookup is incomplete; waiting for complete check evidence')
    : baseVerdict.status === 'healthy'
      && (ci.status !== 'passed' || (release.status !== 'passed' && release.status !== 'not-required')
        || features.status === 'not-proven' || features.unproven.length > 0 || features.unscoped)
      ? pendingVerdict(baseVerdict, 'Landed evidence is incomplete; waiting for CI, release, and feature proof')
      : baseVerdict;
  const failed = ci.status === 'failed' || release.status === 'failed'
    || features.status === 'regressed' || features.regressed.length > 0;
  const healthy = verdict.status === 'healthy' && ci.status === 'passed'
    && (release.status === 'passed' || release.status === 'not-required')
    && features.status === 'passed' && features.regressed.length === 0
    && features.unproven.length === 0 && !features.unscoped;
  const exitCode = healthy ? 0 : failed ? 1 : 2;
  return { verdict, ci, release, features, problems: [...problems], healthy, exitCode };
}
