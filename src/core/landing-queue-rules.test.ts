import assert from 'node:assert/strict';
import test from 'node:test';
import { executeReviewedLanding, executeSafeLanding, type LandingExecutor, type SafeLandingInput } from './landing.js';
import { isLandingPrView, isLandingRepoView } from './landing-view.test.fixture.js';
import { repositoryQueueFixture, requiredCiFixture } from './required-ci.test.fixture.js';

const HEAD = 'a'.repeat(40);
const TRUNK = 'b'.repeat(40);
const MERGED = 'c'.repeat(40);
const ABSENT = [[{ type: 'deletion' }]];
const REQUIRED = [[{ type: 'deletion' }], [{ type: 'merge_queue', parameters: { merge_method: 'SQUASH' } }]];
const MISSING_CI = [{ data: { repository: { object: { oid: HEAD, statusCheckRollup: {
  contexts: { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false } },
} } } } }];

interface Remote {
  readonly rules: unknown;
  readonly ci?: unknown;
  readonly supplied?: string;
}

function fakeGitHub(mergeQueue: boolean, initial: Remote) {
  let remote = initial;
  const events: string[] = [];
  const writes: string[][] = [];
  const answer = (args: readonly string[]): readonly [string, unknown] => {
    if (isLandingRepoView(args)) return ['repo', { defaultBranchRef: { name: 'main', target: { oid: TRUNK } }, nameWithOwner: 'owner/repo' }];
    if (isLandingPrView(args, 42, ['before', 'rollup', 'after', 'auto'])) {
      const merged = writes.length > 0 && !mergeQueue;
      return ['pr', {
        state: merged ? 'MERGED' : 'OPEN', mergedAt: merged ? '2026-01-01T00:00:00Z' : null, baseRefName: 'main',
        headRefOid: HEAD, baseRefOid: TRUNK, mergeCommit: merged ? { oid: MERGED } : null,
        autoMergeRequest: writes.length > 0 ? { enabledAt: '2026-01-01T00:00:00Z' } : null,
        statusCheckRollup: [{ __typename: 'CheckRun', name: 'supplied', status: 'COMPLETED', conclusion: remote.supplied ?? 'SUCCESS' }],
      }];
    }
    if (args.some((arg) => arg.includes('mergeQueueEntry'))) return ['entry', {}];
    const absence = repositoryQueueFixture(args, { repo: 'owner/repo', branch: 'main', trunk: TRUNK });
    if (absence !== undefined) return ['queue', absence];
    const policy = requiredCiFixture(args, { repo: 'owner/repo', branch: 'main', trunk: TRUNK, head: HEAD });
    assert.notEqual(policy, undefined, `unexpected gh ${args.join(' ')}`);
    if (args[1]?.includes('/rules/')) return ['rules', remote.rules];
    return args[1] === 'graphql' ? ['ci', remote.ci ?? policy] : ['branch', policy];
  };
  const executor: LandingExecutor = async (command, args) => {
    assert.equal(command, 'gh');
    if (args[0] === 'pr' && args[1] === 'merge') {
      events.push('merge');
      writes.push([...args]);
      return { stdout: '' };
    }
    const [kind, value] = answer(args);
    events.push(kind);
    if (value instanceof Error) throw value;
    return { stdout: JSON.stringify(value) };
  };
  return { executor, events, writes, change: (next: Remote) => { remote = next; } };
}

function inputFor(executor: LandingExecutor, mergeQueue: boolean, extra: Partial<SafeLandingInput> = {}): SafeLandingInput {
  return {
    repoRoot: '/synthetic', prNumber: 42, mode: 'full', mergeQueue, executor,
    impact: {
      action: 'merge', reasons: [], overlappingFiles: [], lockfileChangedOnBoth: false, callerFilesChanged: [],
      carriedByPatchId: false, evaluatedRefs: { head: HEAD, trunk: TRUNK },
    },
    ...extra,
  };
}

async function landReviewed(mergeQueue: boolean, before: Remote, during: Remote, extra: Partial<SafeLandingInput> = {}) {
  const { executor, events, writes, change } = fakeGitHub(mergeQueue, before);
  const result = await executeReviewedLanding(inputFor(executor, mergeQueue, extra), async () => {
    events.push('confirm');
    change(during);
    return true;
  }, async () => {
    events.push('local');
    return true;
  });
  return { result, events, writes };
}

const PREFLIGHT = ['repo', 'pr', 'branch', 'rules', 'ci'];
const REREAD = ['confirm', 'branch', 'rules', 'ci', 'repo', 'pr'];

const accepted: readonly (readonly [string, boolean, unknown, unknown])[] = [
  ['direct reviewed landing merges when no queue is required throughout', false, ABSENT, ABSENT],
  ['queued reviewed landing keeps auto-merge when no queue is required throughout', true, ABSENT, ABSENT],
  ['queued reviewed landing continues when a queue appears during confirmation', true, ABSENT, REQUIRED],
  ['queued reviewed landing continues when the queue stays required', true, REQUIRED, REQUIRED],
];
for (const [name, mergeQueue, before, during] of accepted) {
  test(name, async () => {
    const { result, events, writes } = await landReviewed(mergeQueue, { rules: before }, { rules: during });
    assert.equal(result.status, mergeQueue ? 'pending-auto-merge' : 'merged', result.reason);
    assert.deepEqual(writes, [['pr', 'merge', '42', '--squash', ...(mergeQueue ? ['--auto'] : []), '--match-head-commit', HEAD]]);
    const reread = mergeQueue ? REREAD : REREAD.toSpliced(-1, 0, 'queue');
    assert.deepEqual(events, [...PREFLIGHT, ...reread, 'local', 'merge', 'pr', ...(mergeQueue ? ['entry'] : [])]);
  });
}

const refused: readonly (readonly [string, boolean, Remote, Remote, RegExp, readonly string[]])[] = [
  ['direct reviewed landing stops before confirmation when a queue is required', false,
    { rules: REQUIRED }, { rules: REQUIRED }, /main requires a merge queue/, PREFLIGHT],
  ['direct reviewed landing stops when a queue appears during confirmation', false,
    { rules: ABSENT }, { rules: REQUIRED }, /main requires a merge queue/, [...PREFLIGHT, ...REREAD]],
  ['queued reviewed landing stops when the required queue disappears during confirmation', true,
    { rules: REQUIRED }, { rules: ABSENT }, /no longer proven/, [...PREFLIGHT, ...REREAD]],
  ['direct reviewed landing reports missing CI before a required queue', false,
    { rules: REQUIRED, ci: MISSING_CI }, { rules: REQUIRED }, /^Required CI .* is missing\./, PREFLIGHT],
];
for (const [name, mergeQueue, before, during, reason, reads] of refused) {
  test(name, async () => {
    const { result, events, writes } = await landReviewed(mergeQueue, before, during);
    assert.equal(result.status, 'blocked');
    assert.match(result.reason, reason);
    assert.deepEqual(events, reads);
    assert.equal(writes.length, 0);
  });
}

for (const mergeQueue of [false, true]) {
  const mode = mergeQueue ? 'queued' : 'direct';
  const [before, during] = mergeQueue ? [REQUIRED, ABSENT] : [ABSENT, REQUIRED];

  test(`${mode} reviewed landing reports CI first when the queue rule also changed or is unreadable`, async () => {
    const cases: readonly (readonly [Remote, RegExp])[] = [
      [{ rules: during, ci: MISSING_CI }, /^Required CI .* is missing\./],
      [{ rules: during, supplied: 'FAILURE' }, /^Required CI .* is failed\./],
      [{ rules: new Error('secret read detail') }, /^Required CI .* is list-unreadable\./],
      [{ rules: [] }, /^Required CI .* is list-unreadable\./],
    ];
    for (const [next, reason] of cases) {
      const { result, writes } = await landReviewed(mergeQueue, { rules: before }, next,
        { requiredChecks: { kind: 'names', names: ['supplied'] } });
      assert.equal(result.status, 'blocked');
      assert.match(result.reason, reason);
      assert.equal(result.reason.includes('secret'), false);
      assert.equal(writes.length, 0);
    }
  });

  test(`${mode} manual landing ignores the queue rule and reads it once`, async () => {
    for (const rules of [ABSENT, REQUIRED]) {
      const { executor, events, writes } = fakeGitHub(mergeQueue, { rules });
      await executeSafeLanding(inputFor(executor, mergeQueue));
      assert.deepEqual(events.slice(0, events.indexOf('merge')), PREFLIGHT);
      assert.equal(writes.length, 1);
    }
  });
}
