import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executeReviewedLanding, executeSafeLanding, type LandingExecutor, type SafeLandingInput } from './landing.js';
import { isLandingPrView, isLandingRepoView } from './landing-view.test.fixture.js';
import { requiredCiFixture } from './required-ci.test.fixture.js';

const head = 'a'.repeat(40);
const trunk = 'b'.repeat(40);

interface Remote {
  readonly head?: string;
  readonly trunk?: string;
  readonly conclusion?: string;
  readonly queue?: { readonly id: string } | null;
  readonly denial?: string;
}

function landing(remote: Remote = {}, options: Partial<SafeLandingInput> = {}) {
  const calls: string[][] = [];
  const merges = () => calls.filter((args) => args[0] === 'pr' && args[1] === 'merge');
  const executor: LandingExecutor = async (_command, args) => {
    calls.push([...args]);
    const reply = (value: unknown) => ({ stdout: JSON.stringify(value) });
    const ci = requiredCiFixture(args, {
      repo: 'owner/repo', branch: 'main', trunk, head,
      ...(remote.conclusion === undefined ? {} : { conclusion: remote.conclusion }),
    });
    if (ci !== undefined) return reply(ci);
    const target = { oid: remote.trunk ?? trunk };
    if (isLandingRepoView(args)) {
      return reply({ defaultBranchRef: { name: 'main', target }, nameWithOwner: 'owner/repo', url: 'https://github.com/owner/repo' });
    }
    if (args[1] === 'graphql' && args.includes('qualified=refs/heads/main')) {
      return reply({ data: { repository: { nameWithOwner: 'owner/repo', ref: { name: 'main', target }, mergeQueue: remote.queue ?? null } } });
    }
    if (args[0] === 'pr' && args[1] === 'merge') {
      if (remote.denial !== undefined) throw new Error(remote.denial);
      return { stdout: '' };
    }
    assert.ok(isLandingPrView(args, 42, ['before', 'after']), args.join(' '));
    const merged = merges().length > 0;
    return reply({
      state: merged ? 'MERGED' : 'OPEN', mergedAt: merged ? '2026-12-24T00:00:00Z' : null, baseRefName: 'main',
      headRefOid: remote.head ?? head, baseRefOid: trunk, mergeCommit: merged ? { oid: 'd'.repeat(40) } : null,
    });
  };
  const input: SafeLandingInput = {
    repoRoot: '/fixture', prNumber: 42, mode: 'full', executor,
    impact: {
      action: 'merge', reasons: ['Verified'], overlappingFiles: [], lockfileChangedOnBoth: false,
      callerFilesChanged: [], carriedByPatchId: false, evaluatedRefs: { head, trunk },
    },
    ...options,
  };
  return { calls, merges, input };
}

test('a manual landing squashes by default and creates a merge commit only when asked', async () => {
  for (const [options, method, preview] of [
    [{}, '--squash', "Would squash merge PR #42 and verify GitHub's response."],
    [{ mergeCommit: false }, '--squash', "Would squash merge PR #42 and verify GitHub's response."],
    [{ mergeCommit: true }, '--merge', "Would create a merge commit for PR #42 and verify GitHub's response."],
  ] as const) {
    const run = landing({}, options);
    assert.deepEqual(await executeSafeLanding({ ...run.input, dryRun: true }), { status: 'dry-run', reason: preview });
    assert.deepEqual(run.calls, []);
    const result = await executeSafeLanding(run.input);
    assert.equal(result.status, 'merged', result.reason);
    assert.deepEqual(run.merges(), [['pr', 'merge', '42', method, '--match-head-commit', head]]);
  }
});

test('a merge commit landing keeps the head, trunk, CI and queue checks', async () => {
  for (const [remote, reason] of [
    [{ head: 'c'.repeat(40) }, /PR head changed/],
    [{ trunk: 'c'.repeat(40) }, /Trunk advanced/],
    [{ conclusion: 'FAILURE' }, /Required CI/],
    [{ queue: { id: 'queue' } }, /main requires a merge queue/],
  ] as const) {
    const run = landing(remote, { mergeCommit: true });
    const result = await executeSafeLanding(run.input);
    assert.equal(result.status, 'blocked', result.reason);
    assert.match(result.reason, reason);
    assert.deepEqual(run.merges(), []);
  }
});

test('a denied merge commit is reported without trying another method', async () => {
  const run = landing({ denial: 'Merge commits are not allowed on this repository.' }, { mergeCommit: true });
  assert.deepEqual(await executeSafeLanding(run.input), {
    status: 'unconfirmed', reason: 'Merge commits are not allowed on this repository.',
  });
  assert.equal(run.merges().length, 1);
});

test('unattended, queued, stacked and reviewed landings refuse a merge commit before any GitHub call', async () => {
  const riskVerdict = { tier: 'low', decision: 'auto-merge', reasons: [] } as const;
  for (const options of [{ mergeQueue: true }, { riskAutoOnly: true, riskVerdict }, { mode: 'stack' }] as const) {
    const run = landing({}, { ...options, mergeCommit: true });
    const result = await executeSafeLanding(run.input);
    assert.equal(result.status, 'blocked');
    assert.match(result.reason, /--merge-commit/);
    assert.deepEqual(run.calls, []);
  }
  const run = landing({}, { mergeCommit: true });
  let confirmations = 0;
  const result = await executeReviewedLanding(run.input, async () => { confirmations += 1; return true; });
  assert.equal(result.status, 'blocked');
  assert.match(result.reason, /--merge-commit/);
  assert.equal(confirmations, 0);
  assert.deepEqual(run.calls, []);
});
