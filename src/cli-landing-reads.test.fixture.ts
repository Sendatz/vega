import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { answer, recordedGh, type GhReply } from './cli-required-ci-reader.test.fixture.js';
import { tryExecGitSyncInProcess } from './core/git.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';

const LINK_FIELDS = 'number,state,headRefOid';
const IDENTITY_FIELDS = 'number,headRefName,baseRefName,headRefOid';
const STATUS_FIELDS = 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup';
const PREFLIGHT_FIELDS = 'state,mergedAt,baseRefName,headRefOid,baseRefOid';
const PREFLIGHT_CI_FIELDS = `${PREFLIGHT_FIELDS},statusCheckRollup`;
const CONFIRM_FIELDS = 'state,mergedAt,baseRefName,headRefOid,mergeCommit';

interface LandingRefs {
  readonly branch: string;
  readonly head: string;
  readonly trunkBranch: 'main' | 'release';
  readonly trunk: string;
}

type PullRequestReads = (refs: LandingRefs) => Readonly<Record<string, Readonly<Record<string, object>>>>;

export const projectedPullRequest: PullRequestReads = ({ branch, head, trunkBranch, trunk }) => {
  const open = { number: 42, state: 'OPEN' };
  const unmerged = { mergedAt: null, mergeCommit: null };
  const statusCheckRollup = [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }];
  const preflight = { ...open, baseRefName: trunkBranch, baseRefOid: trunk, headRefOid: head, ...unmerged, statusCheckRollup };
  return {
    [branch]: {
      [LINK_FIELDS]: { ...open, headRefOid: head },
      [IDENTITY_FIELDS]: { number: 42, headRefName: branch, baseRefName: trunkBranch, headRefOid: head },
      [STATUS_FIELDS]: { ...open, headRefOid: head, ...unmerged, statusCheckRollup },
    },
    '42': {
      [PREFLIGHT_FIELDS]: preflight,
      [PREFLIGHT_CI_FIELDS]: preflight,
      [CONFIRM_FIELDS]: { ...open, baseRefName: trunkBranch, headRefOid: head, ...unmerged },
    },
  };
};

export const summaryPullRequest: PullRequestReads = ({ branch, head, trunkBranch, trunk }) => {
  const summary = {
    number: 42, state: 'OPEN', baseRefName: trunkBranch, baseRefOid: trunk, headRefOid: head,
    mergedAt: null, mergeCommit: null, statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
  };
  return {
    [branch]: { [LINK_FIELDS]: summary, [STATUS_FIELDS]: summary },
    '42': { [PREFLIGHT_FIELDS]: summary, [PREFLIGHT_CI_FIELDS]: summary, [CONFIRM_FIELDS]: summary },
  };
};

function refused(args: readonly string[]): GhReply {
  return { exitCode: 1, stdout: '', stderr: `write or unexpected gh operation blocked: ${args.join(' ')}` };
}

function landingReply(args: readonly string[], refs: LandingRefs, pullRequest: PullRequestReads): GhReply {
  const { head, trunkBranch, trunk } = refs;
  if (isDeepStrictEqual(args, ['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url'])) {
    return answer({
      defaultBranchRef: { name: trunkBranch, target: { oid: trunk } },
      nameWithOwner: 'lab/repo', url: 'https://github.com/lab/repo',
    });
  }
  const [, , selector, , fields] = args;
  if (selector !== undefined && fields !== undefined && isDeepStrictEqual(args, ['pr', 'view', selector, '--json', fields])) {
    const replies = pullRequest(refs);
    const choices = Object.hasOwn(replies, selector) ? replies[selector] : undefined;
    return choices !== undefined && Object.hasOwn(choices, fields) ? answer(choices[fields]) : refused(args);
  }
  const host = args.indexOf('--hostname');
  const ci = host >= 0 && args[host + 1] !== 'github.com'
    ? undefined
    : requiredCiFixture(args, { repo: 'lab/repo', branch: trunkBranch, trunk, head });
  return ci === undefined ? refused(args) : answer(ci);
}

export function landingGh(
  repo: string,
  env: NodeJS.ProcessEnv,
  trunkBranch: LandingRefs['trunkBranch'],
  pullRequest: PullRequestReads,
) {
  let registered: string | undefined;
  let available = true;
  const currentRef = (ref: string): string => {
    try {
      return readFileSync(join(repo, '.git', ref), 'utf8').trim();
    } catch {
      return (tryExecGitSyncInProcess(repo, ['rev-parse', ref], env) ?? '').trim();
    }
  };
  const { workExecutor } = recordedGh((args) => {
    if (!available) return { exitCode: 1, stdout: '', stderr: '' };
    if (registered === undefined) return refused(args);
    const head = currentRef(`refs/heads/${registered}`);
    const trunk = currentRef(`refs/remotes/origin/${trunkBranch}`);
    if (head === '' || trunk === '') return refused(args);
    return landingReply(args, { branch: registered, head, trunkBranch, trunk }, pullRequest);
  });
  return {
    workExecutor,
    register: (branch: string): void => { registered = branch; },
    disconnect: (): void => { available = false; },
  };
}
