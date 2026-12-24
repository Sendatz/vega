import type { PostMergeCheckRun, PostMergeWatchVerdict } from './core/post-merge-watch.js';
import { readAllocationEvidence, type Gh } from './post-merge-allocation.js';

export type { Gh } from './post-merge-allocation.js';

export type Landing =
  | { readonly kind: 'open'; readonly state: 'OPEN' | 'CLOSED' }
  | { readonly kind: 'unknown'; readonly reason: string }
  | {
      readonly kind: 'merged';
      readonly mergeCommitSha: string;
      readonly branch: string | undefined;
      readonly changedFiles: number | undefined;
    };

const REPOSITORY = /^[a-z0-9]+(?:[-_][a-z0-9]+)*\/(?!\.{1,2}(?![\s\S]))[a-z0-9._-]+(?![\s\S])/i;

interface CheckRunPage {
  readonly totalCount: number;
  readonly runs: readonly ParsedCheckRun[];
}

interface ParsedCheckRun {
  readonly id: number;
  readonly headSha: string;
  readonly name: string;
  readonly status: PostMergeCheckRun['status'];
  readonly conclusion: string | null;
  readonly detailsUrl: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function commitSha(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value) || /^0+$/.test(value)) return undefined;
  return value.toLowerCase();
}

function errorText(error: unknown): string {
  return inlineText(error instanceof Error ? error.message : String(error));
}

function inlineText(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, ' ');
}

function parseCheckRun(value: unknown, sha: string): ParsedCheckRun | undefined {
  if (!isRecord(value) || typeof value.id !== 'number' || !Number.isSafeInteger(value.id) || value.id <= 0 ||
    value.head_sha !== sha || typeof value.name !== 'string' || value.name.trim() === '' || value.name.trim() !== value.name ||
    /[\p{Cc}\p{Cf}]/u.test(value.name) || typeof value.status !== 'string' ||
    !(value.conclusion === null || typeof value.conclusion === 'string')) return undefined;

  const status = value.status === 'waiting' || value.status === 'requested' || value.status === 'pending'
    ? 'queued'
    : value.status;
  if (status !== 'queued' && status !== 'in_progress' && status !== 'completed') return undefined;
  if (status !== 'completed' && value.conclusion !== null) return undefined;
  return {
    id: value.id, headSha: value.head_sha, name: value.name, status,
    conclusion: value.conclusion, detailsUrl: value.details_url,
  };
}

function parseCheckRunPages(stdout: string, sha: string): readonly ParsedCheckRun[] | undefined {
  const pages: CheckRunPage[] = [];
  for (const line of stdout.split(/\r?\n/).filter((part) => part.trim() !== '')) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return undefined;
    }
    if (!isRecord(value) || typeof value.total_count !== 'number' || !Number.isSafeInteger(value.total_count) ||
      value.total_count < 0 || !Array.isArray(value.check_runs)) return undefined;
    const runs: ParsedCheckRun[] = [];
    for (const item of value.check_runs) {
      const parsed = parseCheckRun(item, sha);
      if (parsed === undefined) return undefined;
      runs.push(parsed);
    }
    pages.push({ totalCount: value.total_count, runs });
  }

  const first = pages[0];
  if (first === undefined || pages.some((page) => page.totalCount !== first.totalCount)) return undefined;
  const runs = pages.flatMap((page) => page.runs);
  if (first.totalCount !== runs.length || new Set(runs.map((run) => run.id)).size !== runs.length ||
    new Set(runs.map((run) => run.name)).size !== runs.length) return undefined;
  return runs;
}

export async function readLanding(gh: Gh, prNumber: number): Promise<Landing> {
  try {
    const pr: unknown = JSON.parse(await gh('pr', 'view', String(prNumber), '--json', 'state,mergeCommit,baseRefName,changedFiles'));
    if (!isRecord(pr) || typeof pr.state !== 'string') return { kind: 'unknown', reason: 'GitHub returned a malformed pull request.' };
    if (pr.state === 'OPEN' || pr.state === 'CLOSED') return { kind: 'open', state: pr.state };
    if (pr.state !== 'MERGED') return { kind: 'unknown', reason: `GitHub returned an unknown pull request state: ${inlineText(pr.state)}` };
    const mergeCommitSha = isRecord(pr.mergeCommit) ? commitSha(pr.mergeCommit.oid) : undefined;
    if (mergeCommitSha === undefined) {
      return { kind: 'unknown', reason: 'GitHub reports a merged pull request without a valid merge commit.' };
    }
    const { baseRefName, changedFiles } = pr;
    return {
      kind: 'merged', mergeCommitSha,
      branch: typeof baseRefName === 'string' && baseRefName.trim() !== '' && inlineText(baseRefName) === baseRefName
        ? baseRefName : undefined,
      changedFiles: typeof changedFiles === 'number' && Number.isSafeInteger(changedFiles) && changedFiles >= 0 ? changedFiles : undefined,
    };
  } catch (error) {
    return { kind: 'unknown', reason: `Could not read the pull request: ${errorText(error)}` };
  }
}

export async function readCheckRuns(
  gh: Gh, mergeCommitSha: string,
): Promise<{ readonly checks: readonly PostMergeCheckRun[]; readonly problems: string[] }> {
  const sha = commitSha(mergeCommitSha);
  if (sha === undefined) return { checks: [], problems: ['The merge commit identifier is invalid.'] };

  let repositoryJson: string;
  try {
    repositoryJson = await gh('repo', 'view', '--json', 'nameWithOwner');
  } catch (error) {
    return { checks: [], problems: [`Could not read the check runs: ${errorText(error)}`] };
  }

  let repo: unknown;
  try {
    repo = JSON.parse(repositoryJson);
  } catch {
    return { checks: [], problems: ['GitHub returned an invalid repository response.'] };
  }
  if (!isRecord(repo) || typeof repo.nameWithOwner !== 'string' || !REPOSITORY.test(repo.nameWithOwner)) {
    return { checks: [], problems: ['GitHub returned an invalid repository name.'] };
  }

  try {
    const stdout = await gh(
      'api', '--paginate', `repos/${repo.nameWithOwner}/commits/${sha}/check-runs?filter=latest&per_page=100`,
      '--jq', '{total_count,check_runs:[.check_runs[] | {id,head_sha,name,status,conclusion,details_url}]}',
    );
    const runs = parseCheckRunPages(stdout, sha);
    if (runs === undefined) return { checks: [], problems: ['GitHub returned malformed or ambiguous check-run pages.'] };
    const checks: PostMergeCheckRun[] = [];
    for (const run of runs) {
      if (run.status === 'completed' && run.conclusion === 'cancelled' && typeof run.detailsUrl === 'string') {
        const evidence = await readAllocationEvidence(gh, {
          repository: repo.nameWithOwner, mergeCommitSha: sha, name: run.name,
          checkRunId: run.id, detailsUrl: run.detailsUrl,
        });
        checks.push(evidence ?? { name: run.name, status: run.status, conclusion: run.conclusion });
      } else {
        checks.push({ name: run.name, status: run.status, conclusion: run.conclusion });
      }
    }
    return { checks, problems: [] };
  } catch (error) {
    return { checks: [], problems: [`Could not read the check runs: ${errorText(error)}`] };
  }
}

async function readMainline(gh: Gh, prNumber: number, sha: string): Promise<'only-parent' | 'first-parent' | undefined> {
  const repo: unknown = JSON.parse(await gh('repo', 'view', '--json', 'nameWithOwner'));
  if (!isRecord(repo) || typeof repo.nameWithOwner !== 'string' || !REPOSITORY.test(repo.nameWithOwner)) return undefined;
  const commit: unknown = JSON.parse(await gh(
    'api', `repos/${repo.nameWithOwner}/commits/${sha}`, '--jq', '{sha,parents:[.parents[].sha]}',
  ));
  if (!isRecord(commit) || commitSha(commit.sha) !== sha || !Array.isArray(commit.parents)) return undefined;
  const parents = commit.parents.map((parent: unknown) => commitSha(parent));
  if (parents.some((parent) => parent?.length !== sha.length) || new Set([sha, ...parents]).size !== parents.length + 1) return undefined;
  if (parents.length === 1) return 'only-parent';
  if (parents.length !== 2) return undefined;
  const pr: unknown = JSON.parse(await gh('pr', 'view', String(prNumber), '--json', 'headRefOid'));
  return isRecord(pr) && commitSha(pr.headRefOid) === parents[1] ? 'first-parent' : undefined;
}

export async function verifyRevertCommand(
  gh: Gh, prNumber: number, mergeCommitSha: string, verdict: PostMergeWatchVerdict,
): Promise<PostMergeWatchVerdict> {
  const { revertCommand, ...advice } = verdict;
  if (revertCommand === undefined) return verdict;
  const mainline = await readMainline(gh, prNumber, mergeCommitSha).catch(() => undefined);
  if (mainline === 'only-parent') return verdict;
  if (mainline === 'first-parent') return { ...verdict, revertCommand: ['git', 'revert', '--no-edit', '-m', '1', mergeCommitSha] };
  return {
    ...advice,
    summary: `${verdict.summary}; revert command withheld: the merge commit's parents could not be verified, review it manually`,
  };
}
