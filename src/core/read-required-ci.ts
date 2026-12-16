import { readCheckPages } from './check-pages.js';
import { rollupRequiredCiRead } from './ci-rollup.js';
import { classifyRequiredCi, type RequiredCiVerdict } from './required-ci.js';
import { requiredPolicy, type RequiredPolicy } from './required-policy.js';

export type RequiredCiExecutor = (
  command: string,
  args: readonly string[],
  options: { readonly cwd: string },
) => Promise<{ readonly stdout: string }>;

export interface ReadRequiredCiInput {
  readonly repoRoot: string;
  readonly nameWithOwner: string;
  readonly branch: string;
  readonly trunkSha: string;
  readonly headSha: string;
  readonly executor: RequiredCiExecutor;
}

export interface LandingPolicy {
  readonly ci: RequiredCiVerdict;
  readonly queue: 'required' | 'absent' | 'unknown';
}

type JsonRead =
  | { readonly kind: 'value'; readonly value: unknown }
  | { readonly kind: 'unreadable' };

const GRAPHQL_QUERY = `query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) {
  repository(owner:$owner,name:$repo) {
    object(oid:$oid) {
      ... on Commit {
        oid
        statusCheckRollup {
          contexts(first:100,after:$endCursor) {
            totalCount
            nodes {
              __typename
              ... on CheckRun { name status conclusion checkSuite { app { databaseId } } }
              ... on StatusContext { context state }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    }
  }
}`;

function parseIdentity(input: ReadRequiredCiInput): { readonly owner: string; readonly repository: string } | undefined {
  const [owner, repository, extra] = input.nameWithOwner.split('/');
  if (extra !== undefined || owner === undefined || repository === undefined ||
      owner === '.' || owner === '..' || repository === '.' || repository === '..' ||
      !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repository)) return undefined;
  if (!validBranch(input.branch) || !/^[0-9a-f]{40}$/.test(input.trunkSha) ||
      !/^[0-9a-f]{40}$/.test(input.headSha)) return undefined;
  return { owner, repository };
}

function validBranch(branch: string): boolean {
  if (branch.length === 0 || branch === 'HEAD' || branch.startsWith('/') || branch.startsWith('-') || branch === '@' ||
      branch.includes('@{') || branch.includes('..') || /[\x00-\x20\x7f~^:?*\\[]/.test(branch) ||
      branch.endsWith('/') || branch.endsWith('.')) return false;
  for (const character of branch) {
    const codeUnit = character.charCodeAt(0);
    if (character.length === 1 && codeUnit >= 0xd800 && codeUnit <= 0xdfff) return false;
  }
  const segments = branch.split('/');
  return segments.every(segment => segment.length > 0 && !segment.startsWith('.') && !segment.endsWith('.lock'));
}

async function readJson(executor: RequiredCiExecutor, cwd: string, args: readonly string[]): Promise<JsonRead> {
  try {
    const result = await executor('gh', args, { cwd });
    const value: unknown = JSON.parse(result.stdout);
    return { kind: 'value', value };
  } catch {
    return { kind: 'unreadable' };
  }
}

function isArchived(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Readonly<Record<string, unknown>>;
  if (record.archived === true) return true;
  const repository = record.repository;
  return typeof repository === 'object' && repository !== null && !Array.isArray(repository) &&
    (repository as Readonly<Record<string, unknown>>).archived === true;
}

function unreadableList(reason: string, headSha: string): RequiredCiVerdict {
  return classifyRequiredCi(
    { kind: 'unreadable', reason },
    { kind: 'runs', runs: [] },
    headSha,
  );
}

function unreadableRuns(reason: string, names: readonly [string, ...string[]], headSha: string): RequiredCiVerdict {
  return classifyRequiredCi(
    { kind: 'names', names },
    { kind: 'unreadable', reason },
    headSha,
  );
}

function queueState(policy: RequiredPolicy): LandingPolicy['queue'] {
  if (policy.requiredChecks.kind === 'unreadable') return 'unknown';
  return policy.mergeQueue === true ? 'required' : 'absent';
}

export async function readRequiredCi(input: ReadRequiredCiInput): Promise<RequiredCiVerdict> {
  return (await readLandingPolicy(input)).ci;
}

export async function readLandingPolicy(input: ReadRequiredCiInput): Promise<LandingPolicy> {
  const identity = parseIdentity(input);
  if (identity === undefined) {
    return { ci: unreadableList('Repository, branch, or commit identity is invalid.', input.headSha), queue: 'unknown' };
  }

  const { owner, repository } = identity;
  const encodedBranch = encodeURIComponent(input.branch);
  const branchRead = await readJson(input.executor, input.repoRoot, [
    'api', `repos/${owner}/${repository}/branches/${encodedBranch}`,
  ]);
  const rulesRead = await readJson(input.executor, input.repoRoot, [
    'api', `repos/${owner}/${repository}/rules/branches/${encodedBranch}?per_page=100`, '--paginate', '--slurp',
  ]);
  const policy = requiredPolicy(
    branchRead.kind === 'value' && !isArchived(branchRead.value) ? branchRead.value : undefined,
    rulesRead.kind === 'value' ? rulesRead.value : undefined,
    input.branch,
    input.trunkSha,
  );

  return { ci: await readPolicyCi(input, identity, policy), queue: queueState(policy) };
}

async function readPolicyCi(
  input: ReadRequiredCiInput,
  { owner, repository }: { readonly owner: string; readonly repository: string },
  policy: RequiredPolicy,
): Promise<RequiredCiVerdict> {
  if (policy.requiredChecks.kind === 'unreadable') {
    return unreadableList(policy.requiredChecks.reason, input.headSha);
  }
  if (policy.requiredChecks.kind === 'none') {
    return classifyRequiredCi(policy.requiredChecks, { kind: 'runs', runs: [] }, input.headSha);
  }

  const resultRead = await readJson(input.executor, input.repoRoot, [
    'api', 'graphql', '--paginate', '--slurp',
    '-f', `query=${GRAPHQL_QUERY}`,
    '-f', `owner=${owner}`,
    '-f', `repo=${repository}`,
    '-f', `oid=${input.headSha}`,
  ]);
  if (resultRead.kind === 'unreadable') {
    return unreadableRuns('Check result pages could not be read.', policy.requiredChecks.names, input.headSha);
  }

  const pages = readCheckPages(resultRead.value, input.headSha, policy.requiredChecks.names, policy.sources);
  if (pages.kind === 'unreadable') {
    return unreadableRuns('Check result pages are malformed or incomplete.', policy.requiredChecks.names, input.headSha);
  }

  const read = rollupRequiredCiRead(pages.nodes, input.headSha);
  return classifyRequiredCi(policy.requiredChecks, read, input.headSha);
}
