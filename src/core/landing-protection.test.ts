import assert from 'node:assert/strict';
import test from 'node:test';
import { executeSafeLanding, type EvaluatedTrunkImpact, type LandingExecutor } from './landing.js';
import { requiredCiFixture } from './required-ci.test.fixture.js';

const HEAD = '2b240d5683fdb06e5a3198f8aeb6c77878389e58';
const TRUNK = 'b'.repeat(40);
const APP = 'owner/repo';
const URL = 'https://github.com/owner/repo';
const REQUIRED = 'unit';
const impact: EvaluatedTrunkImpact = {
  action: 'merge', reasons: ['Verified'], overlappingFiles: [], lockfileChangedOnBoth: false,
  callerFilesChanged: [], carriedByPatchId: false, evaluatedRefs: { head: HEAD, trunk: TRUNK },
};

interface Policy {
  readonly state?: 'SUCCESS' | 'FAILURE' | 'CANCELLED' | 'IN_PROGRESS';
  readonly appId?: number;
  readonly repo?: unknown;
  readonly pr?: unknown;
  readonly noChecks?: boolean;
  readonly absent?: boolean;
  readonly branchSha?: string;
  readonly failRead?: boolean;
  readonly unknownPolicy?: boolean;
  readonly resultHead?: string;
  readonly runStatus?: 'COMPLETED' | 'IN_PROGRESS' | 'QUEUED';
  readonly conclusion?: string | null;
  readonly duplicate?: boolean;
}

function fixture(policy: Policy, mergeQueue: boolean) {
  const calls: string[][] = [];
  let writes = 0;
  const executor: LandingExecutor = async (command, args) => {
    assert.equal(command, 'gh');
    calls.push([...args]);
    const branch = args[1] === `repos/${APP}/branches/main`;
    const rules = args[1] === `repos/${APP}/rules/branches/main?per_page=100`;
    const graphql = args[1] === 'graphql';
    const data = requiredCiFixture(args, {
      repo: APP, branch: 'main', head: HEAD, trunk: policy.branchSha ?? TRUNK,
      ...(policy.state === undefined ? {} : { conclusion: policy.state }),
      ...(policy.appId === undefined ? {} : { appId: policy.appId }),
    });
    if (policy.failRead === true && args[0] === 'api') throw new Error('private policy response');
    if (args[0] === 'api' && args[1] === `repos/${APP}/git/ref/heads/main`) {
      return { stdout: JSON.stringify({ object: { sha: policy.branchSha ?? TRUNK } }) };
    }
    if (branch) return { stdout: JSON.stringify({ name: 'main', commit: { sha: policy.branchSha ?? TRUNK }, protection: {
      required_status_checks: policy.noChecks === true ? { contexts: [], checks: [] } : {
        contexts: [REQUIRED], checks: [{ context: REQUIRED, app_id: 15368 }],
      },
    } }) };
    if (rules) return { stdout: JSON.stringify(policy.unknownPolicy === true ? [[{ type: 'workflows' }]] : [[]]) };
    if (graphql && args.find(argument => argument.startsWith('query='))?.includes('mergeQueueEntry') === true) {
      return { stdout: JSON.stringify({ data: { repository: { pullRequest: {
        state: 'OPEN', baseRefName: 'main', headRefOid: HEAD,
        mergeQueueEntry: { state: 'QUEUED', headCommit: { oid: HEAD } },
      } } } }) };
    }
    if (graphql && (policy.runStatus !== undefined || policy.conclusion !== undefined || policy.duplicate === true)) {
      const check = {
        __typename: 'CheckRun', name: REQUIRED, status: policy.runStatus ?? 'COMPLETED',
        conclusion: policy.conclusion === undefined ? policy.state ?? 'SUCCESS' : policy.conclusion,
        checkSuite: { app: { databaseId: policy.appId ?? 15368 } },
      };
      const nodes = policy.duplicate === true ? [check, check] : [check];
      return { stdout: JSON.stringify([{ data: { repository: { object: {
        oid: policy.resultHead ?? HEAD,
        statusCheckRollup: { contexts: { nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false } } },
      } } } }]) };
    }
    if (graphql) return { stdout: JSON.stringify(policy.resultHead !== undefined ? [{ data: { repository: { object: {
      oid: policy.resultHead, statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', name: REQUIRED,
        status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { databaseId: 15368 } } }], totalCount: 1,
        pageInfo: { hasNextPage: false } } },
    } } } }] : policy.absent === true ? [{ data: { repository: { object: {
      oid: HEAD, statusCheckRollup: { contexts: { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false } } },
    } } } }] : data ?? []) };
    if (args[0] === 'repo' && args[1] === 'view') return { stdout: JSON.stringify(policy.repo ?? {
      defaultBranchRef: { name: 'main', target: { oid: TRUNK } }, nameWithOwner: APP, url: URL,
    }) };
    if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify(policy.pr ?? {
      state: writes > 0 && !mergeQueue ? 'MERGED' : 'OPEN', mergedAt: writes > 0 && !mergeQueue ? '2026-12-15T00:00:00Z' : null,
      baseRefName: 'main', headRefOid: HEAD, baseRefOid: TRUNK,
      mergeCommit: writes > 0 && !mergeQueue ? { oid: 'd'.repeat(40) } : null,
      ...(writes > 0 && mergeQueue ? { autoMergeRequest: { enabledAt: '2026-12-15T00:00:00Z' } } : {}),
    }) };
    if (args[0] === 'pr' && args[1] === 'merge') { writes += 1; return { stdout: '' }; }
    throw new Error(`unexpected command ${args.join(' ')}`);
  };
  return { executor, calls, writes: () => writes, mergeQueue };
}

for (const mergeQueue of [false, true]) {
  const mode = mergeQueue ? 'queued' : 'direct';
  test(`${mode} landing reads live branch protection and pinned head CI before merge`, async () => {
    const github = fixture({}, mergeQueue);
    const result = await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'full', impact,
      executor: github.executor, mergeQueue });
    if (mergeQueue) {
      assert.equal(result.status, 'queued');
      assert.equal(result.headRefOid, HEAD);
    } else {
      assert.equal(result.status, 'merged');
      assert.equal(result.baseRefName, 'main');
    }
    const mergeIndex = github.calls.findIndex(args => args[0] === 'pr' && args[1] === 'merge');
    const branchIndex = github.calls.findIndex(args => args[1] === `repos/${APP}/branches/main`);
    const graphqlIndex = github.calls.findIndex(args => args[1] === 'graphql');
    const mergeArgs = github.calls[mergeIndex];
    assert.ok(branchIndex >= 0 && graphqlIndex > branchIndex && mergeIndex > graphqlIndex);
    assert.ok(mergeArgs?.includes('--match-head-commit'));
    assert.equal(mergeArgs?.[mergeArgs.indexOf('--match-head-commit') + 1], HEAD);
    const queryArgs = github.calls[graphqlIndex];
    assert.ok(queryArgs?.includes(`oid=${HEAD}`));
    assert.match(queryArgs?.find(argument => argument.startsWith('query=')) ?? '', /statusCheckRollup/);
    assert.match(queryArgs?.find(argument => argument.startsWith('query=')) ?? '', /checkSuite\s*\{\s*app\s*\{\s*databaseId/);
    if (mergeQueue) {
      const queueIndex = github.calls.findIndex(args => args.find(argument => argument.startsWith('query='))?.includes('mergeQueueEntry') === true);
      assert.ok(queueIndex > mergeIndex);
      assert.ok(github.calls[queueIndex]?.some(argument => argument.startsWith('query=')));
    }
    assert.equal(github.writes(), 1);
  });

  for (const [name, policy] of [
    ['required check absent', { absent: true }],
    ['required check failed', { state: 'FAILURE' as const }],
    ['required check cancelled', { state: 'CANCELLED' as const }],
    ['required check pending', { state: 'IN_PROGRESS' as const }],
    ['required check actually in progress', { runStatus: 'IN_PROGRESS' as const, conclusion: null }],
    ['policy unreadable', { failRead: true }],
    ['unknown policy rule', { unknownPolicy: true }],
    ['wrong policy commit', { resultHead: 'c'.repeat(40) }],
    ['wrong check app', { appId: 99 }],
    ['ambiguous duplicate required checks', { duplicate: true }],
    ['branch moved', { branchSha: 'c'.repeat(40) }],
    ['malformed explicit default target', { repo: { defaultBranchRef: { name: 'main', target: {} }, nameWithOwner: APP, url: URL } }],
    ['open PR with mergedAt', { pr: { state: 'OPEN', mergedAt: '2026-12-15T00:00:00Z', baseRefName: 'main', headRefOid: HEAD } }],
  ] as const) {
    test(`${mode} landing blocks when ${name}`, async () => {
      const github = fixture(policy, mergeQueue);
      const result = await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'full', impact,
        executor: github.executor, mergeQueue });
      assert.equal(result.status, 'blocked');
      if (name === 'required check pending') assert.match(result.reason, /is unproven\./);
      if (name === 'required check actually in progress') assert.match(result.reason, /is pending\./);
      if (name === 'ambiguous duplicate required checks') assert.match(result.reason, /runs-unreadable/);
      assert.equal(github.writes(), 0);
    });
  }
}

for (const mergeQueue of [false, true]) {
  test(`${mergeQueue ? 'queued' : 'direct'} landing permits a live policy with no required checks`, async () => {
    const github = fixture({ noChecks: true }, mergeQueue);
    const result = await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'full', impact,
      executor: github.executor, mergeQueue });
    if (mergeQueue) {
      assert.equal(result.status, 'queued');
      assert.equal(result.headRefOid, HEAD);
    } else {
      assert.equal(result.status, 'merged');
    }
    assert.equal(github.writes(), 1);
  });
}

for (const mergeQueue of [false, true]) {
  test(`${mergeQueue ? 'queued' : 'direct'} caller supplied none does not bypass live required checks`, async () => {
    const github = fixture({ state: 'FAILURE' }, mergeQueue);
    const result = await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'full', impact,
      executor: github.executor, requiredChecks: { kind: 'none' }, mergeQueue });
    assert.equal(result.status, 'blocked');
    assert.equal(github.writes(), 0);
  });
}

for (const mergeQueue of [false, true]) {
  test(`routes ${mergeQueue ? 'queued' : 'direct'} live reads to the repository enterprise hostname`, async () => {
    const github = fixture({ repo: {
      defaultBranchRef: { name: 'main', target: { oid: TRUNK } }, nameWithOwner: APP,
      url: 'https://git.example.test:8443/owner/repo',
    } }, mergeQueue);
    await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'full', impact, executor: github.executor, mergeQueue });
    const apiCalls = github.calls.filter(args => args[0] === 'api');
    assert.ok(apiCalls.length > 0);
    assert.ok(apiCalls.every(args => args.at(-2) === '--hostname' && args.at(-1) === 'git.example.test:8443'));
  });
}

test('uses the live Git ref when GitHub omits the default branch target', async () => {
  const github = fixture({ repo: { defaultBranchRef: { name: 'main' }, nameWithOwner: APP, url: URL } }, false);
  const result = await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'full', impact, executor: github.executor });
  assert.ok(result.status === 'merged' || result.status === 'unconfirmed');
  const refIndex = github.calls.findIndex(args => args[1] === `repos/${APP}/git/ref/heads/main`);
  const policyIndex = github.calls.findIndex(args => args[1] === `repos/${APP}/branches/main`);
  assert.ok(refIndex >= 0 && policyIndex > refIndex);
  assert.equal(github.writes(), 1);
});
