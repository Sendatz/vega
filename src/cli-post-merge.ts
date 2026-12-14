import type { PostMergeCheckRun } from './core/post-merge-watch.js';

export type Gh = (...ghArgs: string[]) => Promise<string>;

export type Landing =
  | { readonly kind: 'open'; readonly state: 'OPEN' | 'CLOSED' }
  | { readonly kind: 'unknown'; readonly reason: string }
  | {
      readonly kind: 'merged';
      readonly mergeCommitSha: string;
      readonly branch: string | undefined;
      readonly changedFiles: number | undefined;
    };

const REPOSITORY = /^[a-z0-9]+(?:[-_][a-z0-9]+)*\/(?!\.{1,2}$)[a-z0-9._-]+$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function commitSha(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value) || /^0+$/.test(value)) return undefined;
  return value.toLowerCase();
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function readLanding(gh: Gh, prNumber: number): Promise<Landing> {
  try {
    const pr: unknown = JSON.parse(await gh('pr', 'view', String(prNumber), '--json', 'state,mergeCommit,baseRefName,changedFiles'));
    if (!isRecord(pr) || typeof pr.state !== 'string') return { kind: 'unknown', reason: 'GitHub returned a malformed pull request.' };
    if (pr.state === 'OPEN' || pr.state === 'CLOSED') return { kind: 'open', state: pr.state };
    if (pr.state !== 'MERGED') return { kind: 'unknown', reason: `GitHub returned an unknown pull request state: ${pr.state}` };
    const mergeCommitSha = isRecord(pr.mergeCommit) ? commitSha(pr.mergeCommit.oid) : undefined;
    if (mergeCommitSha === undefined) {
      return { kind: 'unknown', reason: 'GitHub reports a merged pull request without a valid merge commit.' };
    }
    const { baseRefName, changedFiles } = pr;
    return {
      kind: 'merged', mergeCommitSha,
      branch: typeof baseRefName === 'string' && baseRefName.trim() !== '' ? baseRefName : undefined,
      changedFiles: typeof changedFiles === 'number' && Number.isSafeInteger(changedFiles) && changedFiles >= 0 ? changedFiles : undefined,
    };
  } catch (error) {
    return { kind: 'unknown', reason: `Could not read the pull request: ${errorText(error)}` };
  }
}

export async function readCheckRuns(
  gh: Gh, mergeCommitSha: string, parsePages: (stdout: string) => readonly PostMergeCheckRun[],
): Promise<{ readonly checks: readonly PostMergeCheckRun[]; readonly problems: string[] }> {
  try {
    const sha = commitSha(mergeCommitSha);
    if (sha === undefined) throw new Error('Invalid merge commit');
    const repo: unknown = JSON.parse(await gh('repo', 'view', '--json', 'nameWithOwner'));
    if (!isRecord(repo) || typeof repo.nameWithOwner !== 'string' || !REPOSITORY.test(repo.nameWithOwner)) {
      throw new Error('GitHub returned an invalid repository name');
    }
    const stdout = await gh(
      'api', '--paginate', `repos/${repo.nameWithOwner}/commits/${sha}/check-runs`,
      '--jq', '[.check_runs[] | {name, status, conclusion}]',
    );
    return { checks: parsePages(stdout), problems: [] };
  } catch (error) {
    return { checks: [], problems: [`Could not read the check runs: ${errorText(error)}`] };
  }
}
