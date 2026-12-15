import { parseRepository } from '../core/pr-required-ci.js';
import type { WorkExecResult, WorkExecutor } from './work.js';

export interface ObservationQueryOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly executor: WorkExecutor;
}

interface ObservationRepository {
  readonly nameWithOwner: string;
  readonly host: string;
}

const PR_FRAGMENT = 'fragment Pr on PullRequest {number state headRefOid headRefName mergedAt mergeCommit{oid} isCrossRepository baseRepository{nameWithOwner} commits(last:1){nodes{commit{oid statusCheckRollup{state contexts(first:32){nodes{__typename ... on CheckRun{status conclusion}... on StatusContext{state}} pageInfo{hasNextPage}}}}}}}';
const REPOSITORY_FIELDS = 'query($owner:String!,$name:String!,';

function validTimeout(timeoutMs: number): boolean {
  return Number.isFinite(timeoutMs) && timeoutMs > 0;
}

function validHost(host: string): boolean {
  const match = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::([0-9]+))?$/.exec(host);
  const port = match?.[1];
  if (match === null || (port !== undefined && (Number(port) < 1 || Number(port) > 65535))) return false;
  try {
    const parsed = new URL(`https://${host}`);
    return parsed.host === host && parsed.protocol === 'https:' && parsed.pathname === '/' &&
      parsed.username === '' && parsed.password === '';
  } catch {
    return false;
  }
}

function validBranches(branches: readonly string[]): boolean {
  if (branches.length < 1 || branches.length > 20) return false;
  for (let index = 0; index < branches.length; index += 1) {
    if (!Object.hasOwn(branches, index)) return false;
    const branch = branches[index];
    if (typeof branch !== 'string' || branch.trim() === '' || /[\x00-\x1f\x7f]/.test(branch)) return false;
  }
  return true;
}

function validResult(result: WorkExecResult): boolean {
  return result.exitCode === 0 && result.signal === null && result.timedOut === false &&
    result.stdoutTruncated !== true && Buffer.isBuffer(result.stdout) && result.stdout.length > 0;
}

async function readJson(options: ObservationQueryOptions, args: readonly string[]): Promise<unknown | undefined> {
  try {
    const result = await options.executor('gh', args, {
      cwd: options.cwd,
      env: options.env,
      timeoutMs: options.timeoutMs,
    });
    if (!validResult(result)) return undefined;
    return JSON.parse(result.stdout.toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

function queryFor(branches: readonly string[]): string {
  const parameters = branches.map((_, index) => `$b${index}:String!`).join(',');
  const fields = branches.map((_, index) => `q${index}: pullRequests(first:2,headRefName:$b${index}) {nodes{...Pr} pageInfo{hasNextPage}}`).join(' ');
  return `${REPOSITORY_FIELDS}${parameters}){repository(owner:$owner,name:$name){nameWithOwner ${fields}}} ${PR_FRAGMENT}`;
}

export async function readObservationRepo(options: ObservationQueryOptions): Promise<ObservationRepository | undefined> {
  if (!validTimeout(options.timeoutMs)) return undefined;
  const value = await readJson(options, ['repo', 'view', '--json', 'nameWithOwner,url']);
  const repository = parseRepository(value);
  if (repository?.host === undefined) return undefined;
  return { nameWithOwner: repository.nameWithOwner, host: repository.host };
}

export async function readObservationGroup(
  repo: ObservationRepository,
  branches: readonly string[],
  options: ObservationQueryOptions,
): Promise<unknown> {
  if (!validTimeout(options.timeoutMs) || !validBranches(branches) || !validHost(repo.host)) return undefined;
  const [owner, name, extra] = repo.nameWithOwner.split('/');
  if (extra !== undefined || owner === undefined || name === undefined ||
      !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(name) ||
      owner === '.' || owner === '..' || name === '.' || name === '..') return undefined;
  const args = [
    'api', 'graphql', '--hostname', repo.host,
    '-f', `query=${queryFor(branches)}`,
    '-f', `owner=${owner}`,
    '-f', `name=${name}`,
  ];
  for (let index = 0; index < branches.length; index += 1) {
    const branch = branches[index];
    if (branch === undefined) return undefined;
    args.push('-f', `b${index}=${branch}`);
  }
  return readJson(options, args);
}
