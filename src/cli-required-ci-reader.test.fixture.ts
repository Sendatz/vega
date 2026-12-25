import { isDeepStrictEqual } from 'node:util';
import { inProcessCliWorkExecutor } from './cli-test-runner.test.fixture.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import { immediateWorkExecResult, markImmediateWorkExecutor } from './runners/work.js';

export interface GhReply {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RequiredCiRead {
  readonly trunk: string;
  readonly head: string;
  readonly prHead?: string | undefined;
  readonly required?: boolean | undefined;
  readonly conclusion?: string | undefined;
  readonly appId?: number | undefined;
  readonly runHead?: string | undefined;
  readonly emptyRuns?: boolean | undefined;
  readonly pending?: boolean | undefined;
  readonly unreadable: {
    readonly repo?: GhReply | undefined;
    readonly pr?: GhReply | undefined;
    readonly branch?: GhReply | undefined;
    readonly runs?: GhReply | undefined;
  };
}

interface RunsPage {
  readonly data: { readonly repository: { readonly object: {
    oid: string;
    readonly statusCheckRollup: { readonly contexts: { nodes: Record<string, unknown>[]; totalCount: number } };
  } } };
}

export function answer(body: unknown): GhReply {
  return { exitCode: 0, stdout: JSON.stringify(body), stderr: '' };
}

export function requiredCiReply(args: readonly string[], read: RequiredCiRead): GhReply {
  const { trunk, head } = read;
  const asks = (...expected: string[]) => isDeepStrictEqual(args, expected);

  if (asks('repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url')) {
    return read.unreadable.repo ?? answer(
      { defaultBranchRef: { name: 'main', target: { oid: trunk } }, nameWithOwner: 'org/repo', url: 'https://github.com/org/repo' });
  }
  if (asks('pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid')) {
    return read.unreadable.pr ?? answer(
      { state: 'OPEN', mergedAt: null, baseRefName: 'main', headRefOid: read.prHead ?? head, baseRefOid: trunk });
  }

  const ci = isDeepStrictEqual(args.slice(-2), ['--hostname', 'github.com'])
    ? requiredCiFixture(args, {
      repo: 'org/repo', branch: 'main', trunk, head,
      ...(read.conclusion === undefined ? {} : { conclusion: read.conclusion }),
      ...(read.appId === undefined ? {} : { appId: read.appId }),
    })
    : undefined;
  if (ci === undefined) {
    return { exitCode: 97, stdout: '', stderr: `write or unexpected gh operation blocked: ${args.join(' ')}` };
  }
  if (args[1] === 'repos/org/repo/branches/main') {
    return read.unreadable.branch ?? answer(read.required === false
      ? { name: 'main', commit: { sha: trunk }, protection: { required_status_checks: { contexts: [], checks: [] } } }
      : ci);
  }
  if (args[1] !== 'graphql') return answer(ci);
  if (read.unreadable.runs !== undefined) return read.unreadable.runs;
  const pages = ci as RunsPage[];
  for (const { data: { repository: { object } } } of pages) {
    const contexts = object.statusCheckRollup.contexts;
    if (read.runHead !== undefined) object.oid = read.runHead;
    if (read.emptyRuns === true) {
      contexts.nodes = [];
      contexts.totalCount = 0;
    }
    const node = contexts.nodes[0];
    if (read.pending === true && node !== undefined) {
      node.status = 'IN_PROGRESS';
      node.conclusion = null;
    }
  }
  return answer(pages);
}

export function recordedGh(reply: (args: readonly string[]) => GhReply) {
  const calls: string[][] = [];
  const workExecutor = markImmediateWorkExecutor((command, args, options) => {
    if (command !== 'gh') return inProcessCliWorkExecutor(command, args, options);
    calls.push([...args]);
    const { exitCode, stdout, stderr } = reply(args);
    return immediateWorkExecResult({
      exitCode,
      signal: null,
      timedOut: false,
      stdout: Buffer.from(stdout),
      stderr: Buffer.from(stderr),
      durationMs: 0,
    });
  });
  return { workExecutor, readCalls: () => calls.map(call => [...call]) };
}
