export interface PostMergeCheckRun {
  readonly name: string;
  readonly status: 'queued' | 'in_progress' | 'completed';
  readonly conclusion: string | null;
}

export interface PostMergeWatchInput {
  readonly mergeCommitSha: string;
  readonly prNumber: number;
  readonly branch: string;
  readonly checks: readonly PostMergeCheckRun[];
}

export interface PostMergeWatchVerdict {
  readonly status: 'pending' | 'healthy' | 'revert-recommended';
  readonly failedChecks: readonly string[];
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

function assertValidInput({ mergeCommitSha, prNumber, branch }: PostMergeWatchInput): void {
  if (!COMMIT_SHA.test(mergeCommitSha)) {
    throw new Error(`mergeCommitSha must be a 40 or 64 character hex string, got ${mergeCommitSha}`);
  }
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error(`prNumber must be a positive safe integer, got ${prNumber}`);
  }
  if (branch.trim() === '') {
    throw new Error('branch must not be empty');
  }
}

function isFailed({ status, conclusion }: PostMergeCheckRun): boolean {
  return status === 'completed' && conclusion !== null && FAILING_CONCLUSIONS.has(conclusion);
}

export function evaluatePostMergeWatch(input: PostMergeWatchInput): PostMergeWatchVerdict {
  assertValidInput(input);
  const { mergeCommitSha, prNumber, branch, checks } = input;
  const subject = `PR #${prNumber} on ${branch}`;
  const failedChecks = [...new Set(checks.filter(isFailed).map(({ name }) => name))].sort();

  if (failedChecks.length > 0) {
    return {
      status: 'revert-recommended',
      failedChecks,
      revertBranch: `svega/revert-pr-${prNumber}`,
      revertCommand: ['git', 'revert', '--no-edit', mergeCommitSha],
      summary: `${subject}: revert recommended, failed checks: ${failedChecks.join(', ')}`,
    };
  }
  if (checks.length === 0 || checks.some(({ status }) => status !== 'completed')) {
    return { status: 'pending', failedChecks, summary: `${subject}: waiting for checks to complete` };
  }
  return { status: 'healthy', failedChecks, summary: `${subject}: all checks passed` };
}
