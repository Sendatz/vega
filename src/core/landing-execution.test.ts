import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { TrunkImpactVerdict, VerdictRecord } from '../types.js';
import {
  assessLandingRiskFromDiff, executeSafeLanding, formatLandingReportText, type LandingExecutor,
} from './landing.js';
import { isLandingPrView, isLandingRepoView } from './landing-view.test.fixture.js';
import { requiredCiFixture } from './required-ci.test.fixture.js';
import { loadVerdictLedger, recordVerdict, saveVerdictLedger } from './verdict-ledger.js';

type VerdictInput = Omit<VerdictRecord, 'recordedAt'>;

function verdictInput(overrides: Partial<VerdictInput> = {}): VerdictInput {
  return {
    prRef: '#42', headSha: 'original', baseSha: 'base', patchId: 'patch', ownerId: 'owner',
    verifierId: 'verifier', decision: 'pass', summary: 'Observed expected output',
    liveEvidence: ['evidence/receipt.json'], gateSummary: 'All checks passed', gateLoosening: [],
    ...overrides,
  };
}

async function ledgerFixture(t: TestContext): Promise<{ readonly ledger: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'svega-verdict-ledger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { ledger: join(directory, 'evidence', 'verdicts.json') };
}

const mergeImpact = {
  action: 'merge', reasons: ['Verified'], overlappingFiles: [], lockfileChangedOnBoth: false,
  callerFilesChanged: [], carriedByPatchId: false,
} satisfies TrunkImpactVerdict;

test('hands off a verified stack PR without GitHub calls', async () => {
  const executor = async () => { throw new Error('Unexpected GitHub call'); };
  const result = await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'stack', impact: mergeImpact, executor });
  assert.equal(result.status, 'verified');
  assert.match(result.reason, /handoff/i);
  const blocked = await executeSafeLanding({
    repoRoot: '/fixture', prNumber: 42, mode: 'stack',
    impact: { ...mergeImpact, action: 'blocked-no-verdict' }, executor,
  });
  assert.equal(blocked.status, 'blocked');
});

test('blocks full landing without evaluated head and trunk SHAs', async () => {
  const executor = async () => { throw new Error('Unexpected GitHub call'); };
  const result = await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: mergeImpact, executor });
  assert.deepEqual(result, { status: 'blocked', reason: 'Full landing requires evaluated head and trunk commit SHAs.' });
});

const evaluatedRefs = { head: 'a'.repeat(40), trunk: 'b'.repeat(40) };
const fullImpact = { ...mergeImpact, evaluatedRefs };

test('blocks a trunk advance when the PR still reports the evaluated base', async () => {
  for (const remote of ['default branch target', 'Git ref API']) {
    const calls: string[][] = [];
    const executor: LandingExecutor = async (_command, args) => {
      calls.push([...args]);
      const requiredCi = requiredCiFixture(args, {
        repo: 'owner/repo', branch: 'trunk', trunk: 'c'.repeat(40), head: evaluatedRefs.head,
      });
      if (requiredCi !== undefined) return { stdout: JSON.stringify(requiredCi) };
      if (isLandingRepoView(args)) {
        const defaultBranchRef = remote === 'default branch target' ? { name: 'trunk', target: { oid: 'c'.repeat(40) } } : { name: 'trunk' };
        return { stdout: JSON.stringify({
          defaultBranchRef, nameWithOwner: 'owner/repo', url: 'https://github.com/owner/repo',
        }) };
      }
      if (args[0] === 'api' && args[1] === 'repos/owner/repo/git/ref/heads/trunk') {
        assert.deepEqual(args, ['api', 'repos/owner/repo/git/ref/heads/trunk', '--hostname', 'github.com']);
        return { stdout: JSON.stringify({ object: { sha: 'c'.repeat(40) } }) };
      }
      if (!isLandingPrView(args, 42, ['before', 'after'])) throw new Error(`unexpected gh ${args.join(' ')}`);
      return { stdout: JSON.stringify({
        state: 'OPEN', baseRefName: 'trunk', headRefOid: evaluatedRefs.head, baseRefOid: evaluatedRefs.trunk,
      }) };
    };
    const result = await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor });
    assert.equal(result.status, 'blocked', remote);
    assert.match(result.reason, /Trunk advanced since impact evaluation/);
    assert.ok(calls.filter((args) => args[0] === 'pr' && args[1] === 'view').length > 0);
    for (const args of calls.filter((call) => call[0] === 'pr' && call[1] === 'view')) {
      assert.ok(isLandingPrView(args, 42, ['before']));
    }
    assert.equal(calls.some((args) => args[1] === 'merge'), false);
  }
});

test('gates on the live trunk commit when the PR merge-base is older', async () => {
  const mergeBase = '0'.repeat(40);
  const refs = { head: 'a'.repeat(40), trunk: '1'.repeat(40) };
  for (const [liveTrunk, expected] of [[refs.trunk, 'merged'], ['2'.repeat(40), 'blocked']] as const) {
    let merged = false;
    const executor: LandingExecutor = async (_command, args) => {
      const requiredCi = requiredCiFixture(args, {
        repo: 'owner/repo', branch: 'trunk', trunk: liveTrunk, head: refs.head,
      });
      if (requiredCi !== undefined) return { stdout: JSON.stringify(requiredCi) };
      if (isLandingRepoView(args)) {
        return { stdout: JSON.stringify({
          defaultBranchRef: { name: 'trunk', target: { oid: liveTrunk } }, nameWithOwner: 'owner/repo',
        }) };
      }
      if (args[0] === 'pr' && args[1] === 'merge') {
        assert.deepEqual(args, ['pr', 'merge', '42', '--squash', '--match-head-commit', refs.head]);
        merged = true;
        return { stdout: '' };
      }
      if (!isLandingPrView(args, 42, ['before', 'after'])) throw new Error(`unexpected gh ${args.join(' ')}`);
      return { stdout: JSON.stringify({
        state: merged ? 'MERGED' : 'OPEN', baseRefName: 'trunk', headRefOid: refs.head, baseRefOid: mergeBase,
        mergedAt: merged ? '2026-10-01T12:00:00Z' : null, mergeCommit: { oid: 'd'.repeat(40) },
      }) };
    };
    const impact = { ...mergeImpact, evaluatedRefs: refs };
    const result = await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'full', impact, executor });
    assert.equal(result.status, expected, result.reason);
    assert.equal(merged, expected === 'merged');
    if (expected === 'blocked') assert.match(result.reason, /Trunk advanced since impact evaluation/);
  }
});

function fakeGithub(
  baseRefName: string, state: string, mergedAt: string | null, readBack: Record<string, unknown> = {},
) {
  const calls: string[][] = [];
  let mergeRequested = false;
  const executor: LandingExecutor = async (command, args, { cwd }) => {
    assert.equal(command, 'gh');
    assert.equal(cwd, '/fixture');
    calls.push([...args]);
    const requiredCi = requiredCiFixture(args, {
      repo: 'owner/repo', branch: 'trunk', trunk: evaluatedRefs.trunk, head: evaluatedRefs.head,
    });
    if (requiredCi !== undefined) return { stdout: JSON.stringify(requiredCi) };
    if (isLandingRepoView(args)) {
      return { stdout: JSON.stringify({
        defaultBranchRef: { name: 'trunk', target: { oid: evaluatedRefs.trunk } }, nameWithOwner: 'owner/repo',
      }) };
    }
    if (args[0] === 'pr' && args[1] === 'view' && args[2] === '42') {
      assert.ok(isLandingPrView(args, 42, ['before', 'after']));
      const refs = { headRefOid: evaluatedRefs.head, baseRefOid: evaluatedRefs.trunk };
      const value = mergeRequested
        ? { baseRefName, state, mergedAt, ...refs, mergeCommit: { oid: 'd'.repeat(40) }, ...readBack }
        : { baseRefName, state: 'OPEN', mergedAt: null, ...refs };
      return { stdout: JSON.stringify(value) };
    }
    if (args[0] === 'pr' && args[1] === 'merge') {
      assert.deepEqual(args, ['pr', 'merge', '42', '--squash', '--match-head-commit', evaluatedRefs.head]);
      mergeRequested = true;
      return { stdout: 'Merge request accepted' };
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { calls, executor };
}

test('rejected merge requests leave the PR open and a correctly pinned retry can merge', async () => {
  const expectedMerge = ['pr', 'merge', '42', '--squash', '--match-head-commit', evaluatedRefs.head];
  const rejectedMerges = [
    ['pr', 'merge', '43', '--squash', '--match-head-commit', evaluatedRefs.head],
    ['pr', 'merge', '42', '--squash'],
    ['pr', 'merge', '42', '--squash', '--match-head-commit', 'f'.repeat(40)],
    ['pr', 'merge', '42', '--squash', '--match-head-commit', evaluatedRefs.head, '--admin'],
  ];

  for (const rejectedMerge of rejectedMerges) {
    const { executor } = fakeGithub('trunk', 'MERGED', '2026-10-01T12:00:00Z');
    await assert.rejects(() => executor('gh', rejectedMerge, { cwd: '/fixture' }));
    const beforeRetry = await executor('gh', [
      'pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,mergeCommit',
    ], { cwd: '/fixture' });
    assert.deepEqual(JSON.parse(beforeRetry.stdout), {
      baseRefName: 'trunk', state: 'OPEN', mergedAt: null,
      headRefOid: evaluatedRefs.head, baseRefOid: evaluatedRefs.trunk,
    });

    await executor('gh', expectedMerge, { cwd: '/fixture' });
    const afterRetry = await executor('gh', [
      'pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,mergeCommit',
    ], { cwd: '/fixture' });
    assert.deepEqual(JSON.parse(afterRetry.stdout), {
      baseRefName: 'trunk', state: 'MERGED', mergedAt: '2026-10-01T12:00:00Z',
      headRefOid: evaluatedRefs.head, baseRefOid: evaluatedRefs.trunk, mergeCommit: { oid: 'd'.repeat(40) },
    });
  }
});

test('verifies merged state on the GitHub default branch after a squash merge', async () => {
  const mergedAt = '2026-10-01T12:00:00Z';
  const { calls, executor } = fakeGithub('trunk', 'MERGED', mergedAt);
  const result = await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor });
  assert.equal(result.status, 'merged');
  assert.deepEqual(calls.at(-2), ['pr', 'merge', '42', '--squash', '--match-head-commit', evaluatedRefs.head]);
  assert.deepEqual(calls.at(-1), ['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,mergeCommit']);
  assert.ok('mergedAt' in result);
  assert.equal(result.mergedAt, mergedAt);
  assert.equal(result.baseRefName, 'trunk');
});

test('blocks risk-tiered auto-merge without a risk verdict before any GitHub call', async () => {
  const { calls, executor } = fakeGithub('trunk', 'MERGED', '2026-10-01T12:00:00Z');
  const result = await executeSafeLanding({
    repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor, riskAutoOnly: true,
  });
  assert.deepEqual(result, { status: 'blocked', reason: 'Risk-tiered auto-merge requires a LandingRiskVerdict.' });
  assert.deepEqual(calls, []);
});

test('blocks risk-tiered auto-merge when the risk verdict requires human review', async () => {
  const { calls, executor } = fakeGithub('trunk', 'MERGED', '2026-10-01T12:00:00Z');
  const result = await executeSafeLanding({
    repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor, riskAutoOnly: true,
    riskVerdict: { tier: 'medium', decision: 'human-review', reasons: ['lockfile changed'] },
  });
  assert.deepEqual(result, {
    status: 'blocked', reason: 'Risk policy (medium/human-review) blocked auto-merge: lockfile changed',
  });
  assert.deepEqual(calls, []);
});

test('merges when the risk verdict allows auto-merge', async () => {
  const { calls, executor } = fakeGithub('trunk', 'MERGED', '2026-10-01T12:00:00Z');
  const result = await executeSafeLanding({
    repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor, riskAutoOnly: true,
    riskVerdict: { tier: 'low', decision: 'auto-merge', reasons: ['within limits'] },
  });
  assert.equal(result.status, 'merged');
  assert.ok(calls.some((args) => args[1] === 'merge'));
});

test('dry run skips GitHub and reports the planned landing', async () => {
  const { calls, executor } = fakeGithub('trunk', 'MERGED', '2026-10-01T12:00:00Z');
  const result = await executeSafeLanding({
    repoRoot: '/fixture', prNumber: 42, mode: 'full', dryRun: true, impact: fullImpact, executor,
  });
  assert.equal(result.status, 'dry-run');
  assert.deepEqual(calls, []);
});

test('formats trunk impact and landing outcome with relevant evidence', async () => {
  const text = formatLandingReportText({
    ...mergeImpact, action: 'check-merge-result', overlappingFiles: ['yarn.lock'],
    lockfileChangedOnBoth: true, carriedByPatchId: true, callerFilesChanged: ['src/caller.ts'],
  }, { status: 'blocked', reason: 'Run a check on the merge result.' });
  for (const part of ['check-merge-result', 'Verified', 'yarn.lock', 'src/caller.ts', 'patch ID', 'blocked', 'Run a check']) {
    assert.ok(text.includes(part), part);
  }
});

test('rejects blocked full-mode impact and prevents parent-branch landing', async () => {
  const { calls, executor } = fakeGithub('feature/parent', 'MERGED', '2026-10-01T12:00:00Z');
  const base = { repoRoot: '/fixture', prNumber: 42, mode: 'full' as const, executor };
  const blocked = await executeSafeLanding({ ...base, impact: { ...mergeImpact, action: 'check-merge-result' } });
  assert.equal(blocked.status, 'blocked');
  assert.deepEqual(calls, []);
  const parent = await executeSafeLanding({ ...base, impact: fullImpact });
  assert.equal(parent.status, 'blocked');
  assert.equal(calls.some((args) => args[1] === 'merge'), false);
});

test('does not confirm a queued merge, invalid timestamp, or merge into a different base', async () => {
  for (const fixture of [
    fakeGithub('trunk', 'OPEN', null),
    fakeGithub('trunk', 'MERGED', ''),
    fakeGithub('trunk', 'MERGED', '2026'),
    fakeGithub('trunk', 'MERGED', '2026-10-01T12:00:00Z', { baseRefName: 'parent' }),
  ]) {
    const result = await executeSafeLanding({
      repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor: fixture.executor,
    });
    assert.equal(result.status, 'unconfirmed');
    assert.deepEqual(fixture.calls.at(-1), ['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,mergeCommit']);
  }
});

test('requires the evaluated head and a valid merge commit in the GitHub read-back', async () => {
  for (const fields of [{ mergeCommit: {} }, { mergeCommit: { oid: 'not-a-sha' } }, { headRefOid: 'e'.repeat(40) }]) {
    const { executor } = fakeGithub('trunk', 'MERGED', '2026-10-01T12:00:00Z', fields);
    const outcome = await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor });
    assert.equal(outcome.status, 'unconfirmed', JSON.stringify(fields));
  }
});

test('pins the head for auto-merge and distinguishes pending auto-merge from queue admission', async () => {
  for (const [state, autoMergeRequest, expected] of [
    ['OPEN', { enabledAt: '2026-10-01T12:00:00Z' }, 'pending-auto-merge'],
    ['OPEN', null, 'unconfirmed'],
    ['MERGED', null, 'merged'],
  ]) {
    const calls: string[][] = [];
    const executor: LandingExecutor = async (_command, args) => {
      calls.push([...args]);
      const requiredCi = requiredCiFixture(args, {
        repo: 'owner/repo', branch: 'trunk', trunk: evaluatedRefs.trunk, head: evaluatedRefs.head,
      });
      if (requiredCi !== undefined) return { stdout: JSON.stringify(requiredCi) };
      if (isLandingRepoView(args)) return { stdout: JSON.stringify({
        defaultBranchRef: { name: 'trunk', target: { oid: evaluatedRefs.trunk } }, nameWithOwner: 'owner/repo',
      }) };
      if (args[0] === 'pr' && args[1] === 'merge') {
        assert.deepEqual(args, ['pr', 'merge', '42', '--squash', '--auto', '--match-head-commit', evaluatedRefs.head]);
        return { stdout: '' };
      }
      if (args[0] === 'api' && args[1] === 'graphql' && args[3]?.includes('mergeQueueEntry')) {
        assert.deepEqual(args.slice(0, 3), ['api', 'graphql', '-f']);
        return { stdout: JSON.stringify({ data: { repository: { pullRequest: {
          state: 'OPEN', baseRefName: 'trunk', headRefOid: evaluatedRefs.head, mergeQueueEntry: null,
        } } } }) };
      }
      if (!isLandingPrView(args, 42, ['before', 'auto'])) throw new Error(`unexpected gh ${args.join(' ')}`);
      const preflight = args.at(-1)?.endsWith('baseRefOid');
      return { stdout: JSON.stringify({
        state: preflight ? 'OPEN' : state, baseRefName: 'trunk',
        headRefOid: evaluatedRefs.head, baseRefOid: evaluatedRefs.trunk,
        mergedAt: !preflight && state === 'MERGED' ? '2026-10-01T12:01:00Z' : null,
        mergeCommit: { oid: 'd'.repeat(40) },
        autoMergeRequest,
      }) };
    };
    const input = { repoRoot: '/fixture', prNumber: 42, mode: 'full' as const, impact: fullImpact, executor, mergeQueue: true };
    const result = await executeSafeLanding(input);
    const mergeIndex = calls.findIndex((args) => args.join(' ') ===
      `pr merge 42 --squash --auto --match-head-commit ${evaluatedRefs.head}`);
    const postMergeView = ['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,mergeCommit,autoMergeRequest'];
    assert.notEqual(mergeIndex, -1);
    assert.deepEqual(calls[mergeIndex + 1], postMergeView);
    const queueLookups = calls.filter((args) => args[0] === 'api' && args[1] === 'graphql' && args[3]?.includes('mergeQueueEntry'));
    assert.equal(queueLookups.length, state === 'OPEN' ? 1 : 0);
    if (state === 'OPEN') assert.deepEqual(calls[mergeIndex + 2], queueLookups[0]);
    assert.equal(result.status, expected);
    if (expected === 'pending-auto-merge') {
      assert.partialDeepStrictEqual(result, { baseRefName: 'trunk', headRefOid: evaluatedRefs.head });
      assert.match(result.reason, /auto-merge enabled/);
    }
  }
});

test('preserves confirmed auto-merge status when the merge-queue GraphQL lookup fails', async () => {
  const calls: string[][] = [];
  const executor: LandingExecutor = async (_command, args) => {
    calls.push([...args]);
    const requiredCi = requiredCiFixture(args, {
      repo: 'owner/repo', branch: 'trunk', trunk: evaluatedRefs.trunk, head: evaluatedRefs.head,
    });
    if (requiredCi !== undefined) return { stdout: JSON.stringify(requiredCi) };
    if (isLandingRepoView(args)) return { stdout: JSON.stringify({
      defaultBranchRef: { name: 'trunk', target: { oid: evaluatedRefs.trunk } },
      nameWithOwner: 'owner/repo',
    }) };
    if (args[0] === 'pr' && args[1] === 'merge') {
      assert.deepEqual(args, ['pr', 'merge', '42', '--squash', '--auto', '--match-head-commit', evaluatedRefs.head]);
      return { stdout: '' };
    }
    if (args[0] === 'api' && args[1] === 'graphql' && args[3]?.includes('mergeQueueEntry')) {
      assert.deepEqual(args.slice(0, 3), ['api', 'graphql', '-f']);
      throw new Error('GraphQL unavailable');
    }
    if (!isLandingPrView(args, 42, ['before', 'auto'])) throw new Error(`unexpected gh ${args.join(' ')}`);
    return { stdout: JSON.stringify({
      state: 'OPEN', baseRefName: 'trunk', headRefOid: evaluatedRefs.head, baseRefOid: evaluatedRefs.trunk,
      mergedAt: null, autoMergeRequest: { enabledAt: '2026-10-01T12:00:00Z' },
    }) };
  };
  const result = await executeSafeLanding({
    repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor, mergeQueue: true,
  });
  assert.equal(result.status, 'pending-auto-merge');
  const queueIndex = calls.findIndex((args) => args[0] === 'api' && args[1] === 'graphql' && args[3]?.includes('mergeQueueEntry'));
  assert.notEqual(queueIndex, -1);
  assert.deepEqual(calls[queueIndex - 1], [
    'pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,mergeCommit,autoMergeRequest',
  ]);
});

test('confirms active GitHub queue entries for the evaluated pull request', async () => {
  const headCommit = { oid: evaluatedRefs.head };
  const pr = { state: 'OPEN', baseRefName: 'trunk', headRefOid: evaluatedRefs.head };
  const cases = [
    { name: 'missing entry', entry: null, status: 'unconfirmed' },
    { name: 'stale queue head', entry: { state: 'QUEUED', headCommit: { oid: 'f'.repeat(40) } }, status: 'unconfirmed' },
    { name: 'null queue head', entry: { state: 'QUEUED', headCommit: null }, status: 'unconfirmed' },
    { name: 'omitted queue head', entry: { state: 'LOCKED' }, status: 'unconfirmed' },
    { name: 'unmergeable', entry: { state: 'UNMERGEABLE', headCommit }, status: 'unconfirmed' },
    { name: 'moved PR head', entry: { state: 'QUEUED', headCommit }, pr: { headRefOid: 'f'.repeat(40) }, status: 'unconfirmed' },
    { name: 'retargeted PR', entry: { state: 'QUEUED', headCommit }, pr: { baseRefName: 'parent' }, status: 'unconfirmed' },
    { name: 'matching queue head', entry: { state: 'AWAITING_CHECKS', headCommit }, status: 'queued' },
  ];
  for (const { name, entry, pr: changedPr, status } of cases) {
    const calls: string[][] = [];
    const executor: LandingExecutor = async (_command, args) => {
      calls.push([...args]);
      const requiredCi = requiredCiFixture(args, {
        repo: 'owner/repo', branch: 'trunk', trunk: evaluatedRefs.trunk, head: evaluatedRefs.head,
      });
      if (requiredCi !== undefined) return { stdout: JSON.stringify(requiredCi) };
      if (isLandingRepoView(args)) return { stdout: JSON.stringify({
        defaultBranchRef: { name: 'trunk', target: { oid: evaluatedRefs.trunk } },
        nameWithOwner: 'owner/repo', url: 'https://github.example/owner/repo',
      }) };
      if (args[0] === 'pr' && args[1] === 'merge') {
        assert.deepEqual(args, ['pr', 'merge', '42', '--squash', '--auto', '--match-head-commit', evaluatedRefs.head]);
        return { stdout: '' };
      }
      if (args[0] === 'api' && args[1] === 'graphql' && args[3]?.includes('mergeQueueEntry')) return { stdout: JSON.stringify({
        data: { repository: { pullRequest: { ...pr, ...changedPr, mergeQueueEntry: entry } } },
      }) };
      if (isLandingPrView(args, 42, ['before', 'auto'])) {
        return { stdout: JSON.stringify({ ...pr, baseRefOid: evaluatedRefs.trunk, mergedAt: null, autoMergeRequest: null }) };
      }
      throw new Error(`unexpected gh ${args.join(' ')}`);
    };
    const result = await executeSafeLanding({
      repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor, mergeQueue: true,
    });
    assert.equal(result.status, status, name);
    assert.deepEqual(calls.at(-1)?.slice(0, 3), ['api', 'graphql', '-f'], name);
    assert.match(calls.at(-1)?.[3] ?? '', /mergeQueueEntry\{state headCommit\{oid\}\}/, name);
    assert.deepEqual(calls.at(-1)?.slice(4), ['-f', 'owner=owner', '-f', 'name=repo', '-F', 'number=42', '--hostname', 'github.example']);
    if (status === 'queued') {
      assert.deepEqual(result, {
        status: 'queued', reason: 'PR #42 is queued for merge into trunk.', baseRefName: 'trunk', headRefOid: evaluatedRefs.head,
      });
      const report = formatLandingReportText(fullImpact, result);
      assert.match(report, /Landing queued/);
      assert.ok(report.includes(evaluatedRefs.head));
    }
  }
});

test('keeps parallel PR verdict writes in one atomic ledger', async (t) => {
  const { ledger } = await ledgerFixture(t);
  const references = Array.from({ length: 8 }, (_, index) => '#' + String(index + 1));
  await Promise.all(references.map((prRef) => recordVerdict(ledger, verdictInput({ prRef }))));
  assert.deepEqual((await loadVerdictLedger(ledger)).map(({ prRef }) => prRef).sort(), references);
});

test('preserves paid verification attempts across verdicts and deduplicates a retried run', async (t) => {
  const { ledger } = await ledgerFixture(t);
  const first = await recordVerdict(ledger, verdictInput({
    runId: 'run-a', decision: 'fail', metrics: { attempts: 1, durationMs: 100, model: 'A', estimatedCostUsd: 0.1 },
  }));
  const second = verdictInput({ runId: 'run-b', metrics: { attempts: 1, durationMs: 200, model: 'B', estimatedCostUsd: 0.25 } });
  const recorded = await recordVerdict(ledger, second);
  assert.deepEqual(recorded.attemptsHistory, [
    { ...first.metrics, runId: 'run-a', role: 'verifier', decision: 'fail', recordedAt: first.recordedAt },
    { ...second.metrics, runId: 'run-b', role: 'verifier', decision: 'pass', recordedAt: recorded.recordedAt },
  ]);
  const retried = await recordVerdict(ledger, second);
  assert.deepEqual(retried.attemptsHistory, recorded.attemptsHistory);
  assert.deepEqual(await loadVerdictLedger(ledger), [retried]);
});

test('migrates legacy verification metrics when replacing an old verdict', async (t) => {
  const { ledger } = await ledgerFixture(t);
  const metrics = { attempts: 1, durationMs: 100, model: 'A', estimatedCostUsd: 0.1 };
  const legacy = { ...verdictInput({ decision: 'fail', metrics }), recordedAt: '2026-10-01T12:00:00Z' };
  await saveVerdictLedger(ledger, [legacy]);
  const replacement = await recordVerdict(ledger, verdictInput());
  const [attempt] = replacement.attemptsHistory ?? [];
  assert.ok(attempt?.runId);
  assert.partialDeepStrictEqual(attempt, { ...metrics, role: 'verifier', decision: 'fail', recordedAt: legacy.recordedAt });
  assert.deepEqual((await recordVerdict(ledger, verdictInput())).attemptsHistory, [attempt]);
});

test('upgrades a legacy mission import without billing its UUID attempt again', async (t) => {
  const { ledger } = await ledgerFixture(t);
  const liveEvidence = ['mission:old-run/proof', `tree:${'a'.repeat(40)}`, 'gate:check'] as const;
  const legacyEvidence = ['Reviewed the results', liveEvidence[1], 'Compared the gated tree', liveEvidence[0], liveEvidence[2]];
  const metrics = { attempts: 1, durationMs: 100, model: 'reviewer', estimatedCostUsd: 1.5 };
  const independent = await recordVerdict(ledger, verdictInput({ runId: 'independent', metrics: { ...metrics, estimatedCostUsd: 2 } }));
  const recordedAt = '2026-10-01T12:00:00Z';
  const legacyAttempt = { ...metrics, runId: '523c32a4-21e0-466f-b41b-423c3d83e154', recordedAt };
  await saveVerdictLedger(ledger, [{
    ...verdictInput({ liveEvidence: legacyEvidence, metrics: legacyAttempt }), recordedAt,
    attemptsHistory: [...independent.attemptsHistory ?? [], legacyAttempt],
  }]);

  const replay = await recordVerdict(ledger, verdictInput({ liveEvidence, runId: 'mission:old-run:proof', metrics }));
  assert.equal(replay.attemptsHistory?.length, 2);
  assert.equal(replay.attemptsHistory?.reduce((total, entry) => total + (entry.estimatedCostUsd ?? 0), 0), 3.5);
});

test('auto-merges a small production change that includes a test', () => {
  const { tier, decision } = assessLandingRiskFromDiff({
    changedFiles: ['src/a.ts', 'src/a.test.ts'], addedLines: 20, deletedLines: 5,
  });
  assert.deepEqual({ tier, decision }, { tier: 'low', decision: 'auto-merge' });
});

test('requires human review for a production change without a test', () => {
  const { tier, decision } = assessLandingRiskFromDiff({ changedFiles: ['src/a.ts'], addedLines: 20, deletedLines: 5 });
  assert.deepEqual({ tier, decision }, { tier: 'medium', decision: 'human-review' });
});

test('requires human review for a lockfile change', () => {
  const { tier, decision } = assessLandingRiskFromDiff({
    changedFiles: ['package-lock.json', 'src/a.test.ts'], addedLines: 10, deletedLines: 2,
  });
  assert.deepEqual({ tier, decision }, { tier: 'medium', decision: 'human-review' });
});

test('requires human review when a production change only deletes a test', () => {
  const { tier, decision } = assessLandingRiskFromDiff({
    changedFiles: [{ path: 'src/a.ts', status: 'modified' }, { path: 'src/a.test.ts', status: 'deleted' }],
    addedLines: 20, deletedLines: 5,
  });
  assert.deepEqual({ tier, decision }, { tier: 'medium', decision: 'human-review' });
});

test('requires human review when a lockfile is renamed away', () => {
  const { tier, decision, reasons } = assessLandingRiskFromDiff({
    changedFiles: [
      { path: 'docs/old-lock.txt', previousPath: 'package-lock.json', status: 'renamed' },
      { path: 'src/a.test.ts', status: 'modified' },
    ],
    addedLines: 10, deletedLines: 2,
  });
  assert.deepEqual({ tier, decision }, { tier: 'medium', decision: 'human-review' });
  assert.ok(reasons.includes('lockfile changed'));
});
