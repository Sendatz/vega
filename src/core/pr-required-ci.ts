import type { RequiredCiVerdict } from './required-ci.js';
import { readLandingPolicy, type LandingPolicy, type RequiredCiExecutor } from './read-required-ci.js';

export interface ReadPrRequiredCiInput {
  readonly repoRoot: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly trunkSha: string;
  readonly executor: RequiredCiExecutor;
}

export interface ReadTargetRequiredCiInput {
  readonly repoRoot: string;
  readonly headSha: string;
  readonly trunkSha: string;
  readonly branch: string;
  readonly nameWithOwner: unknown;
  readonly url: unknown;
  readonly executor: RequiredCiExecutor;
}

type JsonRead = { readonly ok: true; readonly value: unknown } | { readonly ok: false };
type RepositoryIdentity = { readonly nameWithOwner: string; readonly host: string | undefined };

const INVALID_IDENTITY = 'Pull request, repository, or commit identity is invalid.';
const INVALID_REPOSITORY = 'Repository identity could not be read or does not match the evaluated target.';
const INVALID_PULL_REQUEST = 'Pull request identity could not be read or does not match the evaluated target.';

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCommitSha(value: string): boolean {
  return /^[0-9a-f]{40}$/.test(value);
}

function parseNameWithOwner(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const [owner, repository, extra] = value.split('/');
  if (extra !== undefined || owner === undefined || repository === undefined ||
      owner === '.' || owner === '..' || repository === '.' || repository === '..' ||
      !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repository)) return undefined;
  return value;
}

export function parseRepository(value: unknown): RepositoryIdentity | undefined {
  if (!isRecord(value)) return undefined;
  const nameWithOwner = parseNameWithOwner(value.nameWithOwner);
  if (nameWithOwner === undefined) return undefined;
  if (value.url === undefined) return { nameWithOwner, host: undefined };
  if (typeof value.url !== 'string') return undefined;
  const rawUrl = /^https:\/\/([^/?#]+)(\/[^?#]*)$/.exec(value.url);
  if (rawUrl === null) return undefined;
  const authority = rawUrl[1];
  const path = rawUrl[2];
  if (authority === undefined || path !== `/${nameWithOwner}` || /[\x00-\x20\x7f\\]/.test(value.url) ||
      authority.includes('@') || path.split('/').some(segment => segment === '.' || segment === '..' || /^%2e/i.test(segment))) {
    return undefined;
  }
  const authorityMatch = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::([0-9]+))?$/.exec(authority);
  const rawPort = authorityMatch?.[1];
  if (authorityMatch === null || (rawPort !== undefined && (Number(rawPort) < 1 || Number(rawPort) > 65535))) return undefined;
  try {
    const url = new URL(value.url);
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' ||
        url.search !== '' || url.hash !== '') return undefined;
    if (url.pathname !== `/${nameWithOwner}`) return undefined;
    return { nameWithOwner, host: url.host };
  } catch {
    return undefined;
  }
}

async function readJson(executor: RequiredCiExecutor, cwd: string, args: readonly string[]): Promise<JsonRead> {
  try {
    const response = await executor('gh', args, { cwd });
    return { ok: true, value: JSON.parse(response.stdout) as unknown };
  } catch {
    return { ok: false };
  }
}

function unreadable(reason: string): RequiredCiVerdict {
  return { status: 'list-unreadable', reason };
}

function targetExecutor(executor: RequiredCiExecutor, host: string | undefined): RequiredCiExecutor {
  return async (command, args, options) => {
    if (host === undefined || command !== 'gh' || args[0] !== 'api') return executor(command, args, options);
    return executor(command, [...args, '--hostname', host], options);
  };
}

export async function readTargetRequiredCi(input: ReadTargetRequiredCiInput): Promise<RequiredCiVerdict> {
  return (await readTargetLandingPolicy(input)).ci;
}

export async function readTargetLandingPolicy(input: ReadTargetRequiredCiInput): Promise<LandingPolicy> {
  const nameWithOwner = parseNameWithOwner(input.nameWithOwner);
  if (nameWithOwner === undefined || !isCommitSha(input.headSha) || !isCommitSha(input.trunkSha)) {
    return { ci: unreadable(INVALID_IDENTITY), queue: 'unknown' };
  }
  const repository = parseRepository({ nameWithOwner, url: input.url });
  if (repository === undefined) return { ci: unreadable(INVALID_REPOSITORY), queue: 'unknown' };
  return readLandingPolicy({
    repoRoot: input.repoRoot,
    nameWithOwner,
    branch: input.branch,
    trunkSha: input.trunkSha,
    headSha: input.headSha,
    executor: targetExecutor(input.executor, repository.host),
  });
}

export async function readPrRequiredCi(input: ReadPrRequiredCiInput): Promise<RequiredCiVerdict> {
  if (!Number.isSafeInteger(input.prNumber) || input.prNumber <= 0 ||
      !isCommitSha(input.headSha) || !isCommitSha(input.trunkSha)) return unreadable(INVALID_IDENTITY);

  const repositoryRead = await readJson(input.executor, input.repoRoot,
    ['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url']);
  if (!repositoryRead.ok || !isRecord(repositoryRead.value)) return unreadable(INVALID_REPOSITORY);
  const repository = parseRepository(repositoryRead.value);
  const defaultBranchRef = repositoryRead.value.defaultBranchRef;
  const target = isRecord(defaultBranchRef) ? defaultBranchRef.target : undefined;
  const hasTarget = isRecord(defaultBranchRef) && Object.hasOwn(defaultBranchRef, 'target');
  if (repository === undefined || !isRecord(defaultBranchRef) ||
      typeof defaultBranchRef.name !== 'string' || defaultBranchRef.name.trim() === '' ||
      (hasTarget && (!isRecord(target) || target.oid !== input.trunkSha))) {
    return unreadable(INVALID_REPOSITORY);
  }

  const pullRequestRead = await readJson(input.executor, input.repoRoot,
    ['pr', 'view', String(input.prNumber), '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid']);
  if (!pullRequestRead.ok || !isRecord(pullRequestRead.value)) return unreadable(INVALID_PULL_REQUEST);
  const pullRequest = pullRequestRead.value;
  if (pullRequest.state !== 'OPEN' ||
      (pullRequest.mergedAt !== undefined && pullRequest.mergedAt !== null) ||
      pullRequest.baseRefName !== defaultBranchRef.name || pullRequest.headRefOid !== input.headSha) {
    return unreadable(INVALID_PULL_REQUEST);
  }

  return readTargetRequiredCi({
    repoRoot: input.repoRoot,
    headSha: input.headSha,
    trunkSha: input.trunkSha,
    branch: defaultBranchRef.name,
    nameWithOwner: repository.nameWithOwner,
    url: repositoryRead.value.url,
    executor: input.executor,
  });
}
