import type { AutomationIncident } from './automation-hold.js';

export interface PostMergeCheckRun {
  readonly name: string;
  readonly status: 'queued' | 'in_progress' | 'completed';
  readonly conclusion: string | null;
  readonly attempt?: number;
  readonly stepCount?: number | null;
  readonly allocationNotice?: boolean | null;
}

export interface PostMergeWatchInput {
  readonly mergeCommitSha: string;
  readonly prNumber: number;
  readonly branch: string;
  readonly checks: readonly PostMergeCheckRun[];
  readonly expectedChecks?: readonly string[];
  readonly releaseChecks?: readonly string[];
}

export interface PostMergeWatchVerdict {
  readonly status: 'pending' | 'healthy' | 'revert-recommended' | 'investigate-release' | 'investigate-feature';
  readonly failedChecks: readonly string[];
  readonly causes: PostMergeCauseSummary;
  readonly revertBranch?: string;
  readonly revertCommand?: readonly string[];
  readonly summary: string;
}

const COMMIT_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

const FAILING_CONCLUSIONS: ReadonlySet<string> = new Set([
  'failure',
  'timed_out',
  'action_required',
  'startup_failure',
  'cancelled',
]);

function assertValidInput({ mergeCommitSha, prNumber, branch, expectedChecks = [], releaseChecks = [] }: PostMergeWatchInput): void {
  if (!COMMIT_SHA.test(mergeCommitSha)) {
    throw new Error(`mergeCommitSha must be a 40 or 64 character hex string, got ${mergeCommitSha}`);
  }
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error(`prNumber must be a positive safe integer, got ${prNumber}`);
  }
  if (branch.trim() === '') {
    throw new Error('branch must not be empty');
  }
  assertDisjointChecks(expectedChecks, releaseChecks);
}

function assertDisjointChecks(expectedChecks: readonly string[], releaseChecks: readonly string[]): void {
  const overlap = releaseChecks.filter((name) => expectedChecks.includes(name));
  if (overlap.length > 0) {
    throw new Error(`release checks must not also be expected checks: ${[...new Set(overlap)].join(', ')}`);
  }
}

function nonBlank(names: readonly string[]): readonly string[] {
  return names.filter((name) => name.trim() !== '');
}

function isFailed({ status, conclusion }: PostMergeCheckRun): boolean {
  return status === 'completed' && conclusion !== null && FAILING_CONCLUSIONS.has(conclusion);
}

function isOptionalSkippedOrNeutral(checks: readonly PostMergeCheckRun[], name: string): boolean {
  const named = checks.filter((check) => check.name === name);
  if (named.length === 0) return false;
  const latestAttempt = named.reduce((largest, check) => Math.max(largest, check.attempt ?? 1), -Infinity);
  return named.filter((check) => (check.attempt ?? 1) === latestAttempt).every((check) =>
    check.status === 'completed' && (check.conclusion === 'skipped' || check.conclusion === 'neutral'));
}

function hasLatestSuccessfulCheck(jobs: readonly PostMergeJobEvidence[], names: readonly string[]): boolean {
  return names.some((name) => summarizePostMergeCauses(jobs, [name]).status === 'passed');
}

export function evaluatePostMergeWatch(input: PostMergeWatchInput): PostMergeWatchVerdict {
  assertValidInput(input);
  const { mergeCommitSha, prNumber, branch, checks, expectedChecks = [] } = input;
  const subject = `PR #${prNumber} on ${branch}`;
  const jobs = checks.map(({ name, status, conclusion, attempt = 1, stepCount = null, allocationNotice = null }) => ({
    name, status, conclusion, attempt, stepCount, allocationNotice,
  }));
  const names = [...new Set([...checks.map(({ name }) => name), ...nonBlank(expectedChecks)])];
  const causes = summarizePostMergeCauses(jobs, names);
  const failedChecks = [...causes.failed].sort();
  const releaseChecks = input.releaseChecks ?? [];

  if (failedChecks.length > 0 && failedChecks.every((name) => releaseChecks.includes(name))) {
    return {
      status: 'investigate-release',
      failedChecks,
      causes,
      summary: `${subject}: release check failed, investigate the release instead of reverting: ${failedChecks.join(', ')}`,
    };
  }
  if (failedChecks.length > 0) {
    return {
      status: 'revert-recommended',
      failedChecks,
      causes,
      revertBranch: `svega/revert-pr-${prNumber}`,
      revertCommand: ['git', 'revert', '--no-edit', mergeCommitSha],
      summary: `${subject}: revert recommended, failed checks: ${failedChecks.join(', ')}`,
    };
  }
  const expected = new Set(nonBlank(expectedChecks));
  const hasSuccessfulProof = hasLatestSuccessfulCheck(jobs, names);
  const relevantUnproven = causes.unproven.filter((name) => expected.has(name)
    || !isOptionalSkippedOrNeutral(checks, name) || !hasSuccessfulProof);
  const hasUnresolvedCause = checks.length === 0 || causes.pending.length > 0
    || causes.notAllocated.length > 0 || relevantUnproven.length > 0;
  if (hasUnresolvedCause) {
    const reasons = [
      checks.length === 0 ? 'no checks observed' : '',
      causes.pending.length > 0 ? `pending: ${causes.pending.join(', ')}` : '',
      relevantUnproven.length > 0 ? `unproven: ${relevantUnproven.join(', ')}` : '',
      causes.notAllocated.length > 0 ? `not allocated: ${causes.notAllocated.join(', ')}` : '',
    ].filter((reason) => reason !== '');
    return { status: 'pending', failedChecks, causes, summary: `${subject}: waiting for checks; ${reasons.join('; ')}` };
  }
  return { status: 'healthy', failedChecks, causes, summary: `${subject}: all checks passed` };
}

export interface LandedChecks {
  readonly status: 'passed' | 'failed' | 'not-proven' | 'not-required';
  readonly failedChecks: readonly string[];
  readonly unprovenChecks: readonly string[];
}

const PROVEN_CONCLUSIONS: ReadonlySet<string> = new Set(['success', 'neutral']);

function assessChecks(
  checks: readonly PostMergeCheckRun[], required: readonly string[], observed: readonly PostMergeCheckRun[],
): LandedChecks {
  const failedChecks = [...new Set(observed.filter(isFailed).map(({ name }) => name))].sort();
  const unprovenChecks = [...new Set(required)].filter((name) => {
    const runs = checks.filter((check) => check.name === name);
    return !failedChecks.includes(name) && (runs.length === 0
      || !runs.every(({ status, conclusion }) => status === 'completed' && PROVEN_CONCLUSIONS.has(conclusion ?? '')));
  }).sort();
  const status = failedChecks.length > 0 ? 'failed' : unprovenChecks.length > 0 ? 'not-proven' : 'passed';
  return { status, failedChecks, unprovenChecks };
}

export function assessLandedChecks(
  { checks, expectedChecks = [], releaseChecks = [] }: Pick<PostMergeWatchInput, 'checks' | 'expectedChecks' | 'releaseChecks'>,
): { readonly ci: LandedChecks; readonly release: LandedChecks } {
  const expected = nonBlank(expectedChecks);
  const releaseNames = nonBlank(releaseChecks);
  assertDisjointChecks(expected, releaseNames);
  const ciRuns = checks.filter(({ name }) => !releaseNames.includes(name));
  const required = expected.length > 0 ? expected : ciRuns.map(({ name }) => name);
  const ci = assessChecks(checks, required, ciRuns);
  const release = assessChecks(checks, releaseNames, checks.filter(({ name }) => releaseNames.includes(name)));
  return {
    ci: required.length === 0 && ci.status === 'passed' ? { ...ci, status: 'not-proven' } : ci,
    release: releaseNames.length === 0 ? { ...release, status: 'not-required' } : release,
  };
}

export type LandedHold = Pick<AutomationIncident, 'featureId' | 'reason'>;

export interface LandedFeatureScope {
  readonly status: 'passed' | 'regressed' | 'not-proven';
  readonly selected: readonly string[];
  readonly regressed: readonly string[];
  readonly unproven: readonly string[];
  readonly unscoped: boolean;
}

export function hasFeatureRegression({ status, regressed }: LandedFeatureScope): boolean {
  return status === 'regressed' || regressed.length > 0;
}

export function planLandedHolds(
  ci: LandedChecks, release: LandedChecks, features: LandedFeatureScope,
): readonly LandedHold[] {
  const ciReason = ci.status === 'failed' ? 'ci' : 'missing-proof';
  const holds = new Map<string, LandedHold['reason']>();
  for (const featureId of features.selected) {
    if (features.regressed.includes(featureId)) holds.set(featureId, 'feature');
    else if (!features.unscoped && (ci.status !== 'passed' || features.unproven.includes(featureId))) {
      holds.set(featureId, ci.status === 'failed' ? 'ci' : 'missing-proof');
    }
  }
  const unattributed = holds.size === 0 && (ci.status !== 'passed' || features.status !== 'passed');
  if (features.unscoped || unattributed) holds.set('*', ciReason);
  if (release.status === 'failed') holds.set('@release', 'release');
  if (release.status === 'not-proven') holds.set('@release', 'missing-proof');
  return [...holds].map(([featureId, reason]) => ({ featureId, reason }));
}

export interface PostMergeJobEvidence {
  readonly name: string;
  readonly attempt: number;
  readonly status: 'queued' | 'in_progress' | 'completed';
  readonly conclusion: string | null;
  readonly stepCount: number | null;
  readonly allocationNotice: boolean | null;
}

export type PostMergeJobCause = 'pending' | 'passed' | 'failed' | 'not-allocated' | 'unproven';

export function classifyPostMergeJob(job: PostMergeJobEvidence): PostMergeJobCause {
  if (job.status !== 'completed') return 'pending';
  if (job.conclusion === 'success') return 'passed';
  if (job.conclusion === 'failure' || job.conclusion === 'timed_out') return 'failed';
  if (job.conclusion === 'cancelled' && job.stepCount === 0 && job.allocationNotice === true) return 'not-allocated';
  return 'unproven';
}

export interface PostMergeCauseSummary {
  readonly status: PostMergeJobCause | 'not-required';
  readonly failed: readonly string[];
  readonly pending: readonly string[];
  readonly unproven: readonly string[];
  readonly notAllocated: readonly string[];
}

const CAUSE_ORDER: readonly PostMergeJobCause[] = ['failed', 'pending', 'unproven', 'not-allocated', 'passed'];

function causeOfName(jobs: readonly PostMergeJobEvidence[], name: string): PostMergeJobCause {
  const named = jobs.filter((job) => job.name === name);
  if (named.length === 0) return 'pending';
  const latest = named.reduce((largest, job) => Math.max(largest, job.attempt), -Infinity);
  const latestCauses = named.filter((job) => job.attempt === latest).map(classifyPostMergeJob);
  const cause = CAUSE_ORDER.find((candidate) => latestCauses.includes(candidate)) ?? 'pending';
  if (cause !== 'passed' && named.some((job) => classifyPostMergeJob(job) === 'failed')) return 'failed';
  return cause;
}

export function summarizePostMergeCauses(
  jobs: readonly PostMergeJobEvidence[], names: readonly string[],
): PostMergeCauseSummary {
  const causes = [...new Set(names)].map((name) => ({ name, cause: causeOfName(jobs, name) }));
  const namesOf = (cause: PostMergeJobCause): readonly string[] =>
    causes.filter((entry) => entry.cause === cause).map((entry) => entry.name);
  const status = causes.length === 0
    ? 'not-required'
    : CAUSE_ORDER.find((cause) => causes.some((entry) => entry.cause === cause)) ?? 'not-required';
  return {
    status,
    failed: namesOf('failed'),
    pending: namesOf('pending'),
    unproven: namesOf('unproven'),
    notAllocated: namesOf('not-allocated'),
  };
}
