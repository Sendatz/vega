import assert from 'node:assert/strict';
import test from 'node:test';
import { executeReviewedLanding, executeSafeLanding, type LandingExecutor, type SafeLandingInput } from './landing.js';
import { isLandingPrView, isLandingRepoView } from './landing-view.test.fixture.js';
import { repositoryQueueFixture, requiredCiFixture } from './required-ci.test.fixture.js';

const HEAD = 'a'.repeat(40);
const TRUNK = 'b'.repeat(40);
const MOVED = 'd'.repeat(40);
const URL = 'https://github.com/owner/repo';
const NAMED = { defaultBranchRef: { name: 'main' }, nameWithOwner: 'owner/repo' };
const PINNED = { ...NAMED, defaultBranchRef: { name: 'main', target: { oid: TRUNK } } };
const LINKED = { ...PINNED, url: URL };

function fakeGitHub(mergeQueue: boolean, initial: unknown) {
  let repository = initial;
  let conclusion = 'SUCCESS';
  const events: string[] = [];
  const writes: string[][] = [];
  const answer = (args: readonly string[]): readonly [string, unknown] => {
    if (isLandingRepoView(args)) return ['repo', repository];
    if (isLandingPrView(args, 42, ['before', 'after', 'auto'])) {
      const merged = writes.length > 0 && !mergeQueue;
      return ['pr', {
        state: merged ? 'MERGED' : 'OPEN', mergedAt: merged ? '2026-01-01T00:00:00Z' : null, baseRefName: 'main',
        headRefOid: HEAD, baseRefOid: TRUNK, mergeCommit: merged ? { oid: MOVED } : null,
        autoMergeRequest: writes.length > 0 ? { enabledAt: '2026-01-01T00:00:00Z' } : null,
      }];
    }
    if (args[1] === 'repos/owner/repo/git/ref/heads/main') return ['ref', { object: { sha: TRUNK } }];
    if (args.some((arg) => arg.includes('mergeQueueEntry'))) return ['entry', {}];
    const absence = repositoryQueueFixture(args, {
      repo: 'owner/repo', branch: 'main', trunk: TRUNK, ...(initial === LINKED ? { host: 'github.com' } : {}),
    });
    if (absence !== undefined) return ['queue', absence];
    const policy = requiredCiFixture(args, { repo: 'owner/repo', branch: 'main', trunk: TRUNK, head: HEAD, conclusion });
    assert.notEqual(policy, undefined, `unexpected gh ${args.join(' ')}`);
    if (args[1]?.includes('/rules/')) return ['rules', [[{ type: 'deletion' }]]];
    return [args[1] === 'graphql' ? 'ci' : 'branch', policy];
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
  const change = (next: unknown, ci = 'SUCCESS') => {
    repository = next;
    conclusion = ci;
  };
  return { executor, events, writes, change };
}

function inputFor(executor: LandingExecutor, mergeQueue: boolean): SafeLandingInput {
  return {
    repoRoot: '/synthetic', prNumber: 42, mode: 'full', mergeQueue, executor,
    impact: {
      action: 'merge', reasons: [], overlappingFiles: [], lockfileChangedOnBoth: false, callerFilesChanged: [],
      carriedByPatchId: false, evaluatedRefs: { head: HEAD, trunk: TRUNK },
    },
  };
}

async function landReviewed(mergeQueue: boolean, before: unknown, during: unknown, conclusion?: string) {
  const { executor, events, writes, change } = fakeGitHub(mergeQueue, before);
  const result = await executeReviewedLanding(inputFor(executor, mergeQueue), async () => {
    events.push('confirm');
    change(during, conclusion);
    return true;
  }, async () => {
    events.push('local');
    return true;
  });
  return { result, writes, afterConfirm: events.slice(events.indexOf('confirm') + 1) };
}

const accepted: readonly (readonly [string, unknown, unknown])[] = [
  ['an unchanged repository and target commit', PINNED, PINNED],
  ['an unchanged repository URL', LINKED, LINKED],
  ['a default branch that never supplies its commit', NAMED, NAMED],
  ['a matching commit supplied only after confirmation', NAMED, PINNED],
  ['a commit supplied only before confirmation', PINNED, NAMED],
];

const changed = /^The repository, its default branch or that branch's commit changed during confirmation\./;
const unreadable = /^The repository could not be read after confirmation\./;
const refused: readonly (readonly [string, unknown, unknown, RegExp])[] = [
  ['a different default branch', PINNED, { ...PINNED, defaultBranchRef: { name: 'next', target: { oid: TRUNK } } }, changed],
  ['a different default branch without a commit', NAMED, { ...NAMED, defaultBranchRef: { name: 'next' } }, changed],
  ['a renamed repository', PINNED, { ...PINNED, nameWithOwner: 'owner/renamed' }, changed],
  ['a different owner', PINNED, { ...PINNED, nameWithOwner: 'other/repo' }, changed],
  ['a missing repository name', PINNED, { defaultBranchRef: PINNED.defaultBranchRef }, changed],
  ['a different URL', LINKED, { ...LINKED, url: 'https://github.example/owner/repo' }, changed],
  ['a URL that disappears', LINKED, PINNED, changed],
  ['a URL that appears', PINNED, LINKED, changed],
  ['a moved target commit', PINNED, { ...PINNED, defaultBranchRef: { name: 'main', target: { oid: MOVED } } }, changed],
  ['a mismatched commit supplied only after confirmation', NAMED,
    { ...NAMED, defaultBranchRef: { name: 'main', target: { oid: MOVED } } }, changed],
  ['a malformed target commit', PINNED, { ...PINNED, defaultBranchRef: { name: 'main', target: { oid: 'bad' } } }, changed],
  ['a null target', PINNED, { ...PINNED, defaultBranchRef: { name: 'main', target: null } }, changed],
  ['a null default branch', PINNED, { ...PINNED, defaultBranchRef: null }, changed],
  ['a malformed repository answer', PINNED, [PINNED], unreadable],
  ['a failed repository read', PINNED, new Error('secret read detail'), unreadable],
];

for (const mergeQueue of [false, true]) {
  const mode = mergeQueue ? 'queued' : 'direct';

  for (const [name, before, during] of accepted) {
    test(`${mode} reviewed landing continues with ${name}`, async () => {
      const { result, writes, afterConfirm } = await landReviewed(mergeQueue, before, during);
      assert.equal(result.status, mergeQueue ? 'pending-auto-merge' : 'merged', result.reason);
      assert.equal(writes.length, 1);
      assert.deepEqual(afterConfirm.slice(0, afterConfirm.indexOf('merge')),
        ['branch', 'rules', 'ci', 'repo', ...(mergeQueue ? [] : ['queue']), 'pr', 'local']);
    });
  }

  for (const [name, before, during, reason] of refused) {
    test(`${mode} reviewed landing stops on ${name}`, async () => {
      const { result, writes, afterConfirm } = await landReviewed(mergeQueue, before, during);
      assert.equal(writes.length, 0);
      assert.equal(result.status, 'blocked');
      assert.match(result.reason, reason);
      assert.equal(result.reason.includes('secret'), false);
      assert.deepEqual(afterConfirm, ['branch', 'rules', 'ci', 'repo']);
    });
  }

  test(`${mode} reviewed landing reports failed CI before a changed default branch`, async () => {
    const { result, writes } = await landReviewed(mergeQueue, PINNED,
      { ...PINNED, defaultBranchRef: { name: 'next' } }, 'FAILURE');
    assert.equal(result.status, 'blocked');
    assert.match(result.reason, /^Required CI .* is failed\./);
    assert.equal(writes.length, 0);
  });

  test(`${mode} manual landing reads the repository once`, async () => {
    const { executor, events, writes } = fakeGitHub(mergeQueue, PINNED);
    await executeSafeLanding(inputFor(executor, mergeQueue));
    assert.equal(events.filter((event) => event === 'repo').length, 1);
    assert.equal(writes.length, 1);
  });
}
