import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCliLanding } from '../cli-landing-admission.js';
import { readAutomationHoldSnapshot, recordAutomationHold, resolveAutomationHold } from './automation-hold.js';
import { executeReviewedLanding, executeSafeLanding, type LandingExecutor, type SafeLandingInput } from './landing.js';
import { isLandingPrView, isLandingRepoView } from './landing-view.test.fixture.js';
import { repositoryQueueFixture, requiredCiFixture } from './required-ci.test.fixture.js';
import { computeConfigHash } from './trust.js';

const HEAD = 'a'.repeat(40);
const TRUNK = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);

type Read = 'repo' | 'branch' | 'rules' | 'ci' | 'repo-queue' | 'pr';

interface Remote {
  readonly trunk?: string;
  readonly conclusion?: string;
  readonly pr?: Readonly<Record<string, unknown>>;
  readonly unreadable?: Read;
  readonly answers?: Partial<Record<Read, unknown>>;
}

const rollup = (conclusion: string) => [{ __typename: 'CheckRun', name: 'supplied', status: 'COMPLETED', conclusion }];
const branchRequiring = (...contexts: string[]) => ({
  name: 'main', commit: { sha: TRUNK }, protection: { required_status_checks: { contexts } },
});
const noRuns = [{ data: { repository: { object: { oid: HEAD, statusCheckRollup: {
  contexts: { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false } },
} } } } }];

function readKind(args: readonly string[]): Read {
  if (isLandingRepoView(args)) return 'repo';
  if (isLandingPrView(args, 42, ['before', 'rollup', 'after', 'auto'])) return 'pr';
  if (args[1]?.includes('/rules/')) return 'rules';
  if (repositoryQueueFixture(args, { repo: 'owner/repo', branch: 'main', trunk: TRUNK }) !== undefined) return 'repo-queue';
  return args[1] === 'graphql' ? 'ci' : 'branch';
}

function fakeGitHub(mergeQueue: boolean, initial: Remote = {}) {
  let remote = initial;
  const events: string[] = [];
  const writes: string[][] = [];
  const answer = (kind: Read, args: readonly string[]): unknown => {
    if (remote.unreadable === kind) throw new Error('secret read detail');
    const override = remote.answers?.[kind];
    if (override !== undefined) return override;
    if (kind === 'repo') return { defaultBranchRef: { name: 'main', target: { oid: TRUNK } }, nameWithOwner: 'owner/repo' };
    if (kind === 'repo-queue') return repositoryQueueFixture(args, { repo: 'owner/repo', branch: 'main', trunk: remote.trunk ?? TRUNK });
    if (kind !== 'pr') {
      return requiredCiFixture(args, {
        repo: 'owner/repo', branch: 'main', trunk: remote.trunk ?? TRUNK, head: HEAD, conclusion: remote.conclusion ?? 'SUCCESS',
      });
    }
    const merged = writes.length > 0 && !mergeQueue;
    return {
      state: merged ? 'MERGED' : 'OPEN', mergedAt: merged ? '2026-01-01T00:00:00Z' : null,
      baseRefName: 'main', headRefOid: HEAD, baseRefOid: TRUNK, mergeCommit: merged ? { oid: OTHER } : null,
      autoMergeRequest: writes.length > 0 ? { enabledAt: '2026-01-01T00:00:00Z' } : null,
      statusCheckRollup: rollup('SUCCESS'), ...remote.pr,
    };
  };
  const executor: LandingExecutor = async (command, args) => {
    assert.equal(command, 'gh');
    if (args[0] === 'pr' && args[1] === 'merge') {
      events.push('merge');
      writes.push([...args]);
      return { stdout: '' };
    }
    if (args.some((arg) => arg.includes('mergeQueueEntry'))) return { stdout: '{}' };
    const kind = readKind(args);
    events.push(kind);
    const value = answer(kind, args);
    assert.notEqual(value, undefined, `unexpected gh ${args.join(' ')}`);
    return { stdout: JSON.stringify(value) };
  };
  return { executor, events, writes, change: (next: Remote) => { remote = next; } };
}

function inputFor(executor: LandingExecutor, mergeQueue: boolean, requiredChecks?: SafeLandingInput['requiredChecks']): SafeLandingInput {
  return {
    repoRoot: '/synthetic', prNumber: 42, mode: 'full', mergeQueue, executor,
    impact: {
      action: 'merge', reasons: [], overlappingFiles: [], lockfileChangedOnBoth: false, callerFilesChanged: [],
      carriedByPatchId: false, evaluatedRefs: { head: HEAD, trunk: TRUNK },
    },
    ...(requiredChecks === undefined ? {} : { requiredChecks }),
  };
}

const supplied: SafeLandingInput['requiredChecks'] = { kind: 'names', names: ['supplied'] };

async function landReviewed(mergeQueue: boolean, during: Remote, requiredChecks?: SafeLandingInput['requiredChecks'], before: Remote = {}) {
  const github = fakeGitHub(mergeQueue, before);
  const result = await executeReviewedLanding(inputFor(github.executor, mergeQueue, requiredChecks), async () => {
    github.events.push('confirm');
    github.change(during);
    return true;
  });
  return { result, events: github.events, writes: github.writes };
}

const refusals: readonly (readonly [string, Remote, RegExp, SafeLandingInput['requiredChecks']?])[] = [
  ['required CI failed', { conclusion: 'FAILURE' }, /is failed\./],
  ['required CI was cancelled', { conclusion: 'CANCELLED' }, /is unproven\./],
  ['required CI is missing', { answers: { ci: noRuns } }, /is missing\./],
  ['required CI is unreadable', { unreadable: 'ci' }, /is runs-unreadable\./],
  ['branch protection is unreadable', { unreadable: 'branch' }, /is list-unreadable\./],
  ['a new required check has no result', { answers: { branch: branchRequiring('unit', 'added') } }, /is missing\./],
  ['trunk advanced behind a stale PR base SHA', { trunk: OTHER }, /Branch name or commit does not match/],
  ['the PR was retargeted', { pr: { baseRefName: 'release' } }, /changed during confirmation/],
  ['the PR head moved', { pr: { headRefOid: OTHER } }, /changed during confirmation/],
  ['the PR was closed', { pr: { state: 'CLOSED' } }, /changed during confirmation/],
  ['the PR already merged', { pr: { mergedAt: '2026-01-01T00:00:00Z' } }, /changed during confirmation/],
  ['the PR is unreadable', { unreadable: 'pr' }, /could not be read after confirmation/],
  ['a supplied check failed', { pr: { statusCheckRollup: rollup('FAILURE') } }, /is failed\./, supplied],
  ['the supplied check results are unreadable', { pr: { statusCheckRollup: 'invalid' } }, /is runs-unreadable\./, supplied],
];

const incident = (featureId: string) => ({ featureId, revision: HEAD, reason: 'ci' as const, policyDigest: 'd'.repeat(64) });

const holdChanges: readonly (readonly [string, (dir: string, activeId: string) => Promise<unknown>, boolean])[] = [
  ['holds stay the same', async () => undefined, true],
  ['a hold is recorded', (dir) => recordAutomationHold(dir, incident('*')), false],
  ['a hold is resolved', (dir, activeId) => resolveAutomationHold(dir, activeId, 'operator', 'fixed'), false],
  ['the hold store becomes unreadable', (dir) => writeFile(join(dir, 'holds', 'invalid'), ''), false],
];

for (const [name, change, lands] of holdChanges) {
  test(`direct CLI landing sends ${lands ? 'one merge' : 'no merge'} when ${name} during the last remote read`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'svega-landing-holds-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const active = await recordAutomationHold(dir, incident('unrelated'));
    await resolveAutomationHold(dir, (await recordAutomationHold(dir, incident('fixed'))).id, 'operator', 'fixed');
    const github = fakeGitHub(false);
    let candidateReads = 0;
    const executor: LandingExecutor = async (...call) => {
      const response = await github.executor(...call);
      if (candidateReads === 2 && github.writes.length === 0 && github.events.at(-1) === 'pr') await change(dir, active.id);
      return response;
    };
    const { result } = await runCliLanding({
      ...inputFor(executor, false), mergeQueue: false, riskAutoOnly: true, action: 'merge', env: {},
      riskVerdict: { tier: 'low', decision: 'auto-merge', reasons: [] },
      readCandidate: async () => {
        candidateReads += 1;
        return {
          valid: true, eligible: true, risk: { tier: 'low', decision: 'auto-merge', reasons: [] },
          candidateTreeSha: OTHER, confirmationDigest: computeConfigHash(await readAutomationHoldSnapshot(dir)),
        };
      },
    });
    assert.equal(candidateReads, 3);
    assert.equal(github.writes.length, lands ? 1 : 0, result?.reason);
    if (!lands) assert.match(result?.reason ?? '', /^Automation holds changed or could not be read/);
  });
}

for (const mergeQueue of [false, true]) {
  const mode = mergeQueue ? 'queued' : 'direct';

  for (const [name, during, reason, requiredChecks] of refusals) {
    test(`${mode} reviewed landing sends no merge when ${name} during confirmation`, async () => {
      const { result, events, writes } = await landReviewed(mergeQueue, during, requiredChecks);
      assert.equal(result.status, 'blocked');
      assert.match(result.reason, reason);
      assert.equal(result.reason.includes('secret'), false);
      assert.equal(writes.length, 0);
      assert.equal(events.filter((event) => event === 'confirm').length, 1);
    });
  }

  const accepted: readonly (readonly [string, Remote, SafeLandingInput['requiredChecks']?])[] = [
    ['nothing changed', {}],
    ['supplied checks stay green', {}, supplied],
    ['only the PR base SHA is stale', { pr: { baseRefOid: OTHER } }],
    ['no check is required any more', { answers: { branch: branchRequiring() } }],
  ];
  for (const [name, during, requiredChecks] of accepted) {
    test(`${mode} reviewed landing rereads the target and sends one pinned merge when ${name}`, async () => {
      const { result, events, writes } = await landReviewed(mergeQueue, during, requiredChecks);
      assert.equal(result.status, mergeQueue ? 'pending-auto-merge' : 'merged', result.reason);
      assert.deepEqual(writes, [['pr', 'merge', '42', '--squash', ...(mergeQueue ? ['--auto'] : []), '--match-head-commit', HEAD]]);
      assert.equal(events.filter((event) => event === 'confirm').length, 1);
      const reread = events.slice(events.indexOf('confirm') + 1, events.indexOf('merge'));
      assert.ok(reread.includes('branch') && reread.includes('pr'), reread.join(' '));
    });
  }

  test(`${mode} reviewed landing checks local state once after the last remote read and fails closed`, async () => {
    for (const answer of [async () => false, async () => { throw new Error('secret read detail'); }]) {
      const github = fakeGitHub(mergeQueue);
      const result = await executeReviewedLanding(inputFor(github.executor, mergeQueue), async () => true, () => {
        github.events.push('local');
        return answer();
      });
      assert.match(result.reason, /^Automation holds changed or could not be read/);
      assert.deepEqual([result.status, github.writes.length, github.events.indexOf('local')], ['blocked', 0, github.events.length - 1]);
    }
  });

  test(`${mode} reviewed landing never asks for confirmation when required CI already failed`, async () => {
    const { result, events, writes } = await landReviewed(mergeQueue, {}, undefined, { conclusion: 'FAILURE' });
    assert.equal(result.status, 'blocked');
    assert.equal(events.includes('confirm'), false);
    assert.equal(writes.length, 0);
  });

  test(`${mode} manual landing keeps one read of each source before the merge`, async () => {
    const github = fakeGitHub(mergeQueue);
    await executeSafeLanding(inputFor(github.executor, mergeQueue));
    assert.deepEqual(github.events.slice(0, github.events.indexOf('merge')).sort(), ['branch', 'ci', 'pr', 'repo', 'rules']);
    assert.equal(github.writes.length, 1);
  });
}
