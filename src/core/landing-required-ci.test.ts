import assert from 'node:assert/strict';
import test from 'node:test';
import { executeSafeLanding, type EvaluatedTrunkImpact, type LandingExecutor, type SafeLandingInput } from './landing.js';
import type { RequiredCheckList } from './required-ci.js';
import { isLandingPrView, isLandingRepoView } from './landing-view.test.fixture.js';
import { requiredCiFixture } from './required-ci.test.fixture.js';

const HEAD = '2b240d5683fdb06e5a3198f8aeb6c77878389e58';
const TRUNK = 'b'.repeat(40);
const MERGED = 'd'.repeat(40);
const MAC = 'check (macos-latest)';
const LINUX = 'check (ubuntu-latest)';
const both: RequiredCheckList = { kind: 'names', names: [MAC, LINUX] };
const PREFLIGHT = 'state,mergedAt,baseRefName,headRefOid,baseRefOid';

const impact: EvaluatedTrunkImpact = Object.freeze({
  action: 'merge', reasons: ['Verified'], overlappingFiles: [], lockfileChangedOnBoth: false,
  callerFilesChanged: [], carriedByPatchId: false, evaluatedRefs: { head: HEAD, trunk: TRUNK },
});

const run = (name: string, conclusion: string | null, status = 'COMPLETED') => ({ __typename: 'CheckRun', name, status, conclusion });
const green = [run(LINUX, 'SUCCESS'), run(MAC, 'SUCCESS')];

interface Remote {
  readonly rollup?: unknown;
  readonly head?: string;
  readonly base?: string;
  readonly state?: string;
  readonly liveTrunk?: string;
}

function fakeGitHub(remote: Remote) {
  const calls: string[][] = [];
  let merged = false;
  const executor: LandingExecutor = async (command, args) => {
    assert.equal(command, 'gh');
    calls.push([...args]);
    const requiredCi = requiredCiFixture(args, { repo: 'owner/repo', branch: 'main', trunk: remote.liveTrunk ?? TRUNK, head: HEAD });
    if (requiredCi !== undefined) return { stdout: JSON.stringify(requiredCi) };
    if (isLandingRepoView(args)) {
      return { stdout: JSON.stringify({
        defaultBranchRef: { name: 'main', target: { oid: remote.liveTrunk ?? TRUNK } }, nameWithOwner: 'owner/repo',
      }) };
    }
    if (args.length === 6 && args[0] === 'pr' && args[1] === 'merge' && args[2] === '42' &&
        args[3] === '--squash' && args[4] === '--match-head-commit' && args[5] === HEAD) {
      merged = true;
      return { stdout: '' };
    }
    if (isLandingPrView(args, 42, ['before', 'rollup', 'after'])) {
      return { stdout: JSON.stringify({
        state: merged ? 'MERGED' : remote.state ?? 'OPEN',
        mergedAt: merged ? '2026-12-15T00:00:00Z' : null,
        baseRefName: remote.base ?? 'main',
        headRefOid: remote.head ?? HEAD,
        baseRefOid: TRUNK,
        mergeCommit: merged ? { oid: MERGED } : null,
        ...('rollup' in remote ? { statusCheckRollup: remote.rollup } : {}),
      }) };
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const merges = () => calls.filter((args) => args[0] === 'pr' && args[1] === 'merge').length;
  return { calls, executor, merges };
}

test('the offline fake serves the protected branch SHA and exact required-CI query before merge', async () => {
  const github = fakeGitHub({ rollup: green });
  const query = `query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) {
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
  const branch = await github.executor('gh', ['api', 'repos/owner/repo/branches/main'], { cwd: 'fixture' });
  assert.equal(JSON.parse(branch.stdout).commit.sha, TRUNK);
  const graphql = await github.executor('gh', [
    'api', 'graphql', '--paginate', '--slurp', '-f', `query=${query}`, '-f', 'owner=owner', '-f', 'repo=repo', '-f', `oid=${HEAD}`,
  ], { cwd: 'fixture' });
  const pages = JSON.parse(graphql.stdout);
  assert.equal(pages[0].data.repository.object.oid, HEAD);
  for (let index = 0; index < 2; index += 1) {
    const view = await github.executor('gh', ['pr', 'view', '42', '--json', PREFLIGHT], { cwd: 'fixture' });
    assert.equal(JSON.parse(view.stdout).state, 'OPEN');
  }
});

async function land(remote: Remote, extra: Partial<SafeLandingInput> = {}) {
  const github = fakeGitHub(remote);
  const result = await executeSafeLanding({
    repoRoot: 'fixture', prNumber: 42, mode: 'full', impact, executor: github.executor, requiredChecks: both, ...extra,
  });
  return { result, ...github };
}

const ciBlock = (status: string) => `Required CI for ${HEAD} is ${status}. Read CI again before landing.`;

test('L1 both required checks passed: one merge request, and the preflight asks for the rollup', async () => {
  const { result, merges, calls } = await land({ rollup: green });
  assert.equal(result.status, 'merged', result.reason);
  assert.equal(merges(), 1);
  assert.ok(calls.some((args) => args.join(' ') === `pr view 42 --json ${PREFLIGHT},statusCheckRollup`));
});

const blocked: readonly (readonly [string, Remote, Partial<SafeLandingInput>, string])[] = [
  ['L2 a required check still running', { rollup: [run(LINUX, 'SUCCESS'), run(MAC, '', 'IN_PROGRESS')] }, {}, ciBlock('pending')],
  ['L3 a required check failed', { rollup: [run(LINUX, 'FAILURE'), run(MAC, 'SUCCESS')] }, {}, ciBlock('failed')],
  ['L4 macOS cancelled before it ran (#405)', { rollup: [run(LINUX, 'SUCCESS'), run(MAC, 'CANCELLED')] }, {}, ciBlock('unproven')],
  ['L5 a required check is absent', { rollup: [run(LINUX, 'SUCCESS')] }, {}, ciBlock('missing')],
  ['L6 the rollup was not returned', {}, {}, ciBlock('runs-unreadable')],
  ['L7 the required list could not be read', { rollup: green }, { requiredChecks: { kind: 'unreadable', reason: 'no trusted config' } },
    ciBlock('list-unreadable')],
  ['L8 a name that differs only in case does not count', { rollup: [run(LINUX, 'SUCCESS'), run('Check (macos-latest)', 'SUCCESS')] }, {},
    ciBlock('missing')],
  ['L9 the same name passed in one workflow and failed in another', { rollup: [...green, run(MAC, 'FAILURE')] }, {}, ciBlock('failed')],
  ['L10 the head moved after the proposal: the existing head check wins', { rollup: [run(MAC, 'FAILURE')], head: 'c'.repeat(40) }, {},
    'PR head changed. Evaluate trunk impact again.'],
  ['L11 another base branch: the existing branch check wins', { rollup: [run(MAC, 'FAILURE')], base: 'release' }, {},
    'PR #42 must target main.'],
  ['L12 the trunk advanced: the existing trunk check wins', { rollup: [run(MAC, 'FAILURE')], liveTrunk: 'e'.repeat(40) }, {},
    'Trunk advanced since impact evaluation. Evaluate trunk impact again.'],
  ['L13 a closed PR: the existing open check wins over CI', { rollup: [run(MAC, 'FAILURE')], state: 'CLOSED' }, {},
    'PR #42 must be open for landing.'],
  ['L14 a merge-queue request is held the same way', { rollup: [run(LINUX, 'SUCCESS'), run(MAC, null, 'QUEUED')] },
    { mergeQueue: true }, ciBlock('pending')],
];

for (const [name, remote, extra, reason] of blocked) {
  test(name, async () => {
    const { result, merges } = await land(remote, extra);
    assert.deepStrictEqual(result, { status: 'blocked', reason });
    assert.equal(merges(), 0);
  });
}

test('L15 no checks required: the merge goes ahead even with a failing rollup', async () => {
  const { result, merges } = await land({ rollup: [run(MAC, 'FAILURE')] }, { requiredChecks: { kind: 'none' } });
  assert.equal(result.status, 'merged', result.reason);
  assert.equal(merges(), 1);
});

test('L16 without a required list the preflight and the outcome are exactly as before', async () => {
  const github = fakeGitHub({ rollup: [run(MAC, 'FAILURE')] });
  const result = await executeSafeLanding({ repoRoot: 'fixture', prNumber: 42, mode: 'full', impact, executor: github.executor });
  assert.equal(result.status, 'merged', result.reason);
  assert.equal(github.merges(), 1);
  assert.ok(github.calls.some((args) => args.join(' ') === `pr view 42 --json ${PREFLIGHT}`));
  assert.equal(github.calls.some((args) => args[0] === 'pr' && args[1] === 'view'
    && args.includes('--json') && args[4]?.split(',').includes('statusCheckRollup')), false);
});

test('L17 a dry run reads nothing from GitHub', async () => {
  const { result, calls } = await land({ rollup: [run(MAC, 'FAILURE')] }, { dryRun: true });
  assert.equal(result.status, 'dry-run');
  assert.equal(calls.length, 0);
});

test('L18 a risk policy without auto-merge blocks before any GitHub read', async () => {
  const { result, calls } = await land({ rollup: green }, {
    riskAutoOnly: true,
    riskVerdict: { tier: 'medium', decision: 'human-review', reasons: ['large change'] },
  });
  assert.equal(result.status, 'blocked');
  assert.equal(calls.length, 0);
});

test('L19 an impact that is not merge blocks before any GitHub read', async () => {
  const github = fakeGitHub({ rollup: green });
  const result = await executeSafeLanding({
    repoRoot: 'fixture', prNumber: 42, mode: 'full', impact: { ...impact, action: 'check-merge-result' }, executor: github.executor,
    requiredChecks: both,
  });
  assert.equal(result.status, 'blocked');
  assert.equal(github.calls.length, 0);
});

test('L20 a passing status context counts as a required check', async () => {
  const { result, merges } = await land({ rollup: [...green, { __typename: 'StatusContext', context: 'ci/legacy', state: 'SUCCESS' }] }, {
    requiredChecks: { kind: 'names', names: [MAC, 'ci/legacy'] },
  });
  assert.equal(result.status, 'merged', result.reason);
  assert.equal(merges(), 1);
});

test('a rejected merge request for another PR leaves PR 42 open until the pinned retry', async () => {
  const github = fakeGitHub({ rollup: green });
  const merge = (pr: string) => github.executor('gh', ['pr', 'merge', pr, '--squash', '--match-head-commit', HEAD], { cwd: 'fixture' });
  const state = async (): Promise<unknown> => {
    const view = await github.executor('gh', ['pr', 'view', '42', '--json', PREFLIGHT], { cwd: 'fixture' });
    const body: unknown = JSON.parse(view.stdout);
    assert.ok(typeof body === 'object' && body !== null && 'state' in body);
    return body.state;
  };
  await assert.rejects(merge('43'), /unexpected gh pr merge 43 /);
  assert.equal(await state(), 'OPEN');
  await merge('42');
  assert.equal(await state(), 'MERGED');
});
