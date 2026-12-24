import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCliLanding, type CliLandingInput } from './cli-landing-admission.js';
import { assessLandingBudget } from './cli-landing-budget.js';
import { hermeticGitEnv, initCommittedGitRepo } from './cli-test-runner.test.fixture.js';
import { tryCommitAllLooseSync, tryReadLooseCommitTree, tryResolveLooseHeadSync } from './core/git.js';
import type { LandingExecutor, LocalStateCheck } from './core/landing.js';
import { isLandingPrView, isLandingRepoView } from './core/landing-view.test.fixture.js';
import { repositoryQueueFixture, requiredCiFixture } from './core/required-ci.test.fixture.js';
import { withAmbientEnv } from './core/signing-env.js';
import {
  computePortableTestBudgetPolicyDigest, createTestBudgetReceipt, writeStoredTestBudgetReceipt, type TestBudgetReceiptInput,
} from './core/test-budget-receipt.js';
import type { CandidateTestBudgetOptions } from './runners/test-budget-candidate.js';
import type { PackOrigin, TestBudgetModeReceipt } from './types.js';

interface Refs {
  readonly head: string;
  readonly trunk: string;
}

const APP = 'owner/repo';
const KEY = 'synthetic-budget-key';
const REFS: Refs = { head: 'a'.repeat(40), trunk: 'b'.repeat(40) };
const origin: PackOrigin = { packId: 'test-pack', scope: 'org', source: '/trusted/pack' };
const policy: CandidateTestBudgetOptions['policy'] = {
  policyPreset: 'standard',
  tests: { unit: { command: 'node --test', origin } },
  testBudget: {
    version: 1, enforce: 'locked', origins: [origin],
    modes: { unit: { adapter: 'node-test', require: { cases: 'observed' }, origins: [origin], locked: true } },
  },
};
const passing: TestBudgetModeReceipt = {
  adapter: 'node-test', coverage: 'observed', scope: 'candidate', evidenceDigest: 'e'.repeat(64),
  decision: 'pass', totalUnits: 1, totalCases: 1,
};

const mergeCall = (refs: Refs) => `pr merge 42 --squash --match-head-commit ${refs.head}`;

async function land(
  refs: Refs,
  budgetCurrent: LocalStateCheck | undefined,
  duringCi: () => Promise<unknown> = async () => undefined,
  changes: Partial<CliLandingInput> = {},
) {
  const events: string[] = [];
  const target = { repo: APP, branch: 'main', ...refs };
  let merged = false;
  const answer = async (args: readonly string[]): Promise<unknown> => {
    const ci = requiredCiFixture(args, target);
    if (ci !== undefined) {
      if (args[1] === 'graphql') {
        events.push('ci');
        await duringCi();
      }
      return ci;
    }
    const queue = repositoryQueueFixture(args, target);
    if (queue !== undefined) {
      events.push('queue');
      return queue;
    }
    if (isLandingRepoView(args)) {
      return { defaultBranchRef: { name: 'main', target: { oid: refs.trunk } }, nameWithOwner: APP };
    }
    if (isLandingPrView(args, 42, ['before', 'after'])) {
      return {
        state: merged ? 'MERGED' : 'OPEN', mergedAt: merged ? '2026-01-01T00:00:00Z' : null, baseRefName: 'main',
        headRefOid: refs.head, baseRefOid: refs.trunk, mergeCommit: merged ? { oid: 'd'.repeat(40) } : null,
      };
    }
    assert.deepEqual(args.slice(0, 2), ['pr', 'merge'], `unexpected gh ${args.join(' ')}`);
    events.push(args.join(' '));
    merged = true;
    return {};
  };
  const executor: LandingExecutor = async (command, args) => {
    assert.equal(command, 'gh');
    return { stdout: JSON.stringify(await answer(args)) };
  };
  const { result } = await runCliLanding({
    repoRoot: '/fixture', prNumber: 42, mode: 'full', action: 'merge', mergeQueue: false, riskAutoOnly: false, env: {}, executor,
    impact: {
      action: 'merge', reasons: [], overlappingFiles: [], lockfileChangedOnBoth: false, callerFilesChanged: [],
      carriedByPatchId: false, evaluatedRefs: refs,
    },
    readCandidate: async () => { throw new Error('unexpected candidate read'); },
    ...(budgetCurrent === undefined ? {} : {
      budgetCurrent: () => {
        events.push('budget');
        return budgetCurrent();
      },
    }),
    ...changes,
  });
  return { status: result?.status, reason: result?.reason ?? '', events };
}

async function budgetFixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'svega-landing-budget-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'repo');
  const cacheRoot = join(root, 'cache');
  const gitEnv = { ...process.env, ...hermeticGitEnv };
  initCommittedGitRepo(repoRoot, { 'math.mjs': 'export const one = 1;\n' }, 'trunk');
  const trunk = withAmbientEnv(gitEnv, () => tryResolveLooseHeadSync(repoRoot));
  await writeFile(join(repoRoot, 'math.mjs'), 'export const one = 1;\nexport const two = 2;\n');
  const head = withAmbientEnv(gitEnv, () => tryCommitAllLooseSync(repoRoot, { message: 'change' }));
  assert.ok(trunk !== undefined && head !== undefined);
  const candidateTreeSha = await withAmbientEnv(gitEnv, () => tryReadLooseCommitTree(repoRoot, head));
  assert.ok(candidateTreeSha !== undefined);

  const pins = { baseSha: trunk, headSha: head, trunkSha: trunk, ownerId: 'Builder', verifierId: 'Reviewer', signingKey: KEY };
  const options: CandidateTestBudgetOptions = { ...pins, repoRoot, cacheRoot, requireSignature: true, policy };
  const receipt = (changes: Partial<TestBudgetReceiptInput> = {}) => createTestBudgetReceipt({
    ...pins, candidateTreeSha, policyDigest: computePortableTestBudgetPolicyDigest(policy), modes: { unit: passing }, ...changes,
  });
  const issue = (changes?: Partial<TestBudgetReceiptInput>) => writeStoredTestBudgetReceipt(cacheRoot, receipt(changes));
  return { refs: { head, trunk }, options, receipt, issue };
}

test('a budget receipt that stops matching during the CI read blocks the manual merge until it is reissued', async (t) => {
  const { refs, options, receipt, issue } = await budgetFixture(t);
  const path = await issue();
  const receipts = dirname(path);
  const budget = await assessLandingBudget(options);
  assert.ok(budget.kind === 'valid');

  const invalidations: readonly (readonly [string, () => Promise<unknown>])[] = [
    ['removed', () => rm(path)],
    ['malformed', () => writeFile(path, '{')],
    ['edited', () => writeFile(path, JSON.stringify({ ...receipt(), verifierId: 'Someone else' }))],
    ['signed with another key', () => issue({ signingKey: 'another-key' })],
    ['issued for another policy', () => issue({ policyDigest: 'f'.repeat(64) })],
    ['issued for another trunk', () => issue({ trunkSha: refs.head })],
    ['issued for another base', () => issue({ baseSha: refs.head })],
    ['issued for another owner', () => issue({ ownerId: 'Another builder' })],
    ['issued by another verifier', () => issue({ verifierId: 'Another reviewer' })],
    ['missing a required mode', () => issue({ modes: {} })],
    ['weaker than required', () => issue({ modes: { unit: { ...passing, coverage: 'structural-only' } } })],
    ['unreadable', async () => {
      await rm(receipts, { recursive: true });
      await writeFile(receipts, '');
    }],
  ];
  for (const [name, invalidate] of invalidations) {
    await rm(receipts, { recursive: true, force: true });
    await issue();
    const outcome = await land(refs, budget.budgetCurrent, invalidate);
    assert.deepEqual([outcome.status, outcome.events], ['blocked', ['ci', 'budget']], name);
    assert.match(outcome.reason, /test-budget receipt.*svega pr verify-budget --pr 42/, name);
  }

  await rm(receipts, { recursive: true, force: true });
  await issue();
  const retried = await land(refs, budget.budgetCurrent);
  assert.deepEqual([retried.status, retried.events], ['merged', ['ci', 'budget', mergeCall(refs)]], retried.reason);
});

test('a matching budget receipt reissued during the CI read allows one merge of the evaluated head', async (t) => {
  const { refs, options, issue } = await budgetFixture(t);
  const path = await issue({ issuedAt: '2026-01-01T00:00:00.000Z' });
  const budget = await assessLandingBudget(options);
  assert.ok(budget.kind === 'valid');
  const outcome = await land(refs, budget.budgetCurrent, async () => {
    await rm(path);
    await issue({ issuedAt: '2026-01-02T00:00:00.000Z' });
  });
  assert.deepEqual([outcome.status, outcome.events], ['merged', ['ci', 'budget', mergeCall(refs)]], outcome.reason);
});

test('a missing budget receipt is refused at assessment', async (t) => {
  const { options } = await budgetFixture(t);
  const budget = await assessLandingBudget(options);
  assert.ok(budget.kind === 'blocked');
  assert.match(budget.reason, /^Candidate test-budget receipt required: .*missing or malformed/);
});

test('any budget answer other than true blocks squash and merge commits without exposing the error', async () => {
  const answers: readonly LocalStateCheck[] = [
    async () => false,
    async () => JSON.parse('{}').missing,
    async () => JSON.parse('"true"'),
    async () => { throw new Error('secret receipt detail'); },
    () => { throw new Error('secret receipt detail'); },
  ];
  for (const [index, answer] of answers.entries()) {
    for (const mergeCommit of [false, true]) {
      const outcome = await land(REFS, answer, undefined, { mergeCommit });
      const reads = mergeCommit ? ['ci', 'queue', 'budget'] : ['ci', 'budget'];
      assert.deepEqual([outcome.status, outcome.events], ['blocked', reads], `answer ${index}`);
      assert.match(outcome.reason, /test-budget receipt/);
      assert.equal(outcome.reason.includes('secret'), false);
    }
  }
});

test('a policy exception that expires during the budget recheck is never merged', async (t) => {
  const expiresAt = '2020-01-02T01:00:00.000Z';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2020-01-02T00:30:00.000Z') });
  const outcome = await land({ ...REFS }, async () => {
    t.mock.timers.setTime(Date.parse(expiresAt));
    return true;
  }, undefined, {
    impact: {
      action: 'merge', reasons: [], overlappingFiles: [], lockfileChangedOnBoth: false, callerFilesChanged: [],
      carriedByPatchId: false, evaluatedRefs: { ...REFS, exceptionExpiresAt: expiresAt },
    },
  });
  assert.deepEqual([outcome.status, outcome.events], ['blocked', ['ci', 'queue', 'budget']]);
  assert.match(outcome.reason, /policy exception.*expired/i);
});

test('landings without a budget still merge, and stack or dry-run landings never recheck one', async () => {
  const ordinary = await land(REFS, undefined);
  assert.deepEqual([ordinary.status, ordinary.events], ['merged', ['ci', mergeCall(REFS)]], ordinary.reason);
  const refuse = async () => false;
  const stack = await land(REFS, refuse, undefined, { mode: 'stack' });
  assert.deepEqual([stack.status, stack.events], ['verified', []]);
  const dryRun = await land(REFS, refuse, undefined, { dryRun: true });
  assert.deepEqual([dryRun.status, dryRun.events], ['dry-run', []]);
});
