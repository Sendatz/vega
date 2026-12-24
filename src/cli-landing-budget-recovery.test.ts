import assert from 'node:assert/strict';
import test from 'node:test';
import { assessLandingBudget } from './cli-landing-budget.js';
import { landingBudgetRecovery, landingResultForDisplay } from './cli-landing-guidance.js';
import { executeSafeLanding, formatLandingReportText, type LandingExecutor, type LocalStateCheck } from './core/landing.js';
import { isLandingPrView, isLandingRepoView } from './core/landing-view.test.fixture.js';
import { repositoryQueueFixture, requiredCiFixture } from './core/required-ci.test.fixture.js';
import type { PackOrigin, TrunkImpactVerdict } from './types.js';

type RecoveryInput = Parameters<typeof landingBudgetRecovery>[1];

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const TRUNK = 'c'.repeat(40);
const CWD = '/cache/reviewed worktree';
const TASK = ['task', 'check-merge', 'task-1'];
const PR = ['pr', 'check-merge', '--pr', '42'];
const POST_CI_PROBLEM = 'The candidate test-budget receipt is no longer valid or could not be read after required CI.';
const IMPACT: TrunkImpactVerdict = {
  action: 'merge', reasons: [], overlappingFiles: [], lockfileChangedOnBoth: false, callerFilesChanged: [], carriedByPatchId: false,
};
const missing: RecoveryInput = {
  budget: { kind: 'blocked', reason: 'Receipt missing.', receiptOnly: true }, result: undefined, mode: 'full',
  prNumber: 42, reviewRef: '42', target: TASK, cwd: CWD, patch: { baseSha: BASE, headSha: HEAD }, trunkSha: TRUNK,
};

function request(
  flags: readonly string[] = [], trunk?: string, commits: Readonly<Record<string, string>> = {}, homeOverride?: string,
) {
  return {
    flag: (name: string) => flags.includes(name), value: (name: string) => name === 'trunk' ? trunk : commits[name],
    ...(homeOverride === undefined ? {} : { homeOverride }),
  };
}

function verifyArgs(trunk: string): readonly string[] {
  return ['pr', 'verify-budget', '--pr', '42', '--base', BASE, '--head', HEAD, '--trunk', trunk];
}

async function landAfterCi(budgetCurrent: LocalStateCheck, exceptionExpiresAt?: string) {
  const target = { repo: 'owner/repo', branch: 'main', head: HEAD, trunk: TRUNK };
  const executor: LandingExecutor = async (_command, args) => {
    const view = isLandingRepoView(args)
      ? { defaultBranchRef: { name: 'main', target: { oid: TRUNK } }, nameWithOwner: target.repo }
      : isLandingPrView(args, 42, ['before'])
        ? { state: 'OPEN', mergedAt: null, baseRefName: 'main', headRefOid: HEAD, baseRefOid: TRUNK }
        : undefined;
    const answer = view ?? requiredCiFixture(args, target) ?? repositoryQueueFixture(args, target);
    assert.ok(answer !== undefined, `unexpected gh ${args.join(' ')}`);
    return { stdout: JSON.stringify(answer) };
  };
  return executeSafeLanding({
    repoRoot: '/fixture', prNumber: 42, mode: 'full', executor,
    impact: {
      ...IMPACT,
      evaluatedRefs: { head: HEAD, trunk: TRUNK, ...(exceptionExpiresAt === undefined ? {} : { exceptionExpiresAt }) },
    },
  }, budgetCurrent);
}

test('a missing budget receipt leads to pinned verification and a repeat of the same check', () => {
  const cases: readonly (readonly [readonly string[], readonly string[], string | undefined, string, readonly string[]])[] = [
    [TASK, [], 'main', 'main', ['--trunk', 'main']],
    [PR, [], 'main', 'main', ['--trunk', 'main']],
    [PR, [], undefined, TRUNK, []],
    [TASK, ['merge-commit'], 'origin/release-1.2', 'origin/release-1.2', ['--merge-commit', '--trunk', 'origin/release-1.2']],
    [TASK, ['merge', 'dry-run', 'json'], undefined, TRUNK, []],
  ];
  for (const [target, flags, trunk, verifiedTrunk, options] of cases) {
    const verify = verifyArgs(verifiedTrunk);
    const check = [...target, ...options];
    assert.deepEqual(landingBudgetRecovery(request(flags, trunk), { ...missing, target }), {
      budgetRecovery: { cwd: CWD, verify, check },
      next: `From the reviewed worktree, run svega ${verify.join(' ')}, then run svega ${check.join(' ')}`,
    });
  }
});

test('a PR follow-up check keeps explicit commits as their evaluated SHAs', () => {
  const cases: readonly (readonly [Readonly<Record<string, string>>, readonly string[]])[] = [
    [{ head: HEAD }, ['--head', HEAD]],
    [{ head: 'a$(id)' }, ['--head', HEAD]],
    [{ base: 'main~1' }, ['--base', BASE]],
    [{ base: 'origin/main', head: 'feature' }, ['--base', BASE, '--head', HEAD]],
  ];
  for (const [commits, pinned] of cases) {
    const verify = verifyArgs('main');
    const check = [...PR, ...pinned, '--merge-commit', '--trunk', 'main'];
    assert.deepEqual(landingBudgetRecovery(request(['merge-commit'], 'main', commits), { ...missing, target: PR }), {
      budgetRecovery: { cwd: CWD, verify, check },
      next: `From the reviewed worktree, run svega ${verify.join(' ')}, then run svega ${check.join(' ')}`,
    });
  }
});

test('a task follow-up check never receives commit options', () => {
  const recovery = landingBudgetRecovery(request([], 'main', { base: 'main~1', head: 'feature' }), missing);
  assert.deepEqual(recovery?.budgetRecovery.check, [...TASK, '--trunk', 'main']);
});

test('a late budget refusal keeps the explicit PR head in the follow-up check', async () => {
  const result = await landAfterCi(async () => false);
  const recovery = landingBudgetRecovery(request([], undefined, { head: 'feature' }), {
    ...missing, budget: { kind: 'valid', budgetCurrent: async () => false }, result, target: PR,
  });
  assert.deepEqual(recovery?.budgetRecovery.check, [...PR, '--head', HEAD]);
  assert.ok(recovery?.next.endsWith(`then run svega ${PR.join(' ')} --head ${HEAD}`));
});

test('an unsafe trunk is replaced by its commit and the text never shows the worktree path', () => {
  for (const trunk of ['a$(id)', 'a;id', 'a b', '--merge', 'main\n', '']) {
    const recovery = landingBudgetRecovery(request([], trunk), missing);
    assert.ok(recovery !== undefined);
    assert.deepEqual(recovery.budgetRecovery, { cwd: CWD, verify: verifyArgs(TRUNK), check: [...TASK, '--trunk', TRUNK] });
    assert.equal(recovery.next.includes(CWD), false);
    assert.doesNotMatch(recovery.next, /[$;\n]|--merge|fresh|record-review/u);
  }
});

const HOME = '/tmp/other home/it\'s $(id); --merge "x"';
const HOME_ADVICE = ', adding --home with this run\'s absolute home directory to both commands';

test('an explicit home is replayed by both recovery commands and stays out of the text', () => {
  for (const target of [PR, TASK]) {
    const verify = verifyArgs('main');
    const check = [...target, '--merge-commit', '--trunk', 'main'];
    assert.deepEqual(landingBudgetRecovery(request(['merge-commit'], 'main', {}, HOME), { ...missing, target }), {
      budgetRecovery: { cwd: CWD, verify: [...verify, '--home', HOME], check: [...check, '--home', HOME] },
      next: `From the reviewed worktree, run svega ${verify.join(' ')}, then run svega ${check.join(' ')}${HOME_ADVICE}`,
    });
  }
});

test('a late budget refusal replays the explicit home in both recovery commands', async () => {
  const budgetCurrent: LocalStateCheck = async () => false;
  const result = await landAfterCi(budgetCurrent);
  for (const target of [PR, TASK]) {
    const recovery = landingBudgetRecovery(request([], undefined, {}, HOME), {
      ...missing, budget: { kind: 'valid', budgetCurrent }, result, target,
    });
    assert.deepEqual(recovery?.budgetRecovery, {
      cwd: CWD, verify: [...verifyArgs(TRUNK), '--home', HOME], check: [...target, '--home', HOME],
    });
    assert.equal(recovery?.next,
      `From the reviewed worktree, run svega ${verifyArgs(TRUNK).join(' ')}, then run svega ${target.join(' ')}${HOME_ADVICE}`);
  }
});

test('an explicit home shows the late budget problem once beside the only recovery', async () => {
  const budgetCurrent: LocalStateCheck = async () => false;
  const result = await landAfterCi(budgetCurrent);
  assert.ok(result.status === 'blocked');
  assert.ok(result.reason.startsWith(`${POST_CI_PROBLEM} From the reviewed worktree, run svega `));
  const home = request([], undefined, {}, HOME);
  for (const target of [PR, TASK]) {
    const recovery = landingBudgetRecovery(home, {
      ...missing, budget: { kind: 'valid', budgetCurrent }, result, target,
    });
    const shown = landingResultForDisplay(home, result, recovery);
    assert.deepEqual(shown, { status: 'blocked', blocker: 'test-budget-receipt', reason: POST_CI_PROBLEM });
    assert.equal(formatLandingReportText(IMPACT, shown), `Trunk impact: merge\nLanding blocked. ${POST_CI_PROBLEM}`);
  }
});

test('a result is untouched without a home, a recovery or a late budget blocker', async () => {
  const budgetCurrent: LocalStateCheck = async () => false;
  const late = await landAfterCi(budgetCurrent);
  const home = request([], undefined, {}, HOME);
  const input: RecoveryInput = { ...missing, budget: { kind: 'valid', budgetCurrent }, result: late };
  const recovery = landingBudgetRecovery(home, input);
  assert.ok(recovery !== undefined);
  const bare = landingBudgetRecovery(request(), input);
  assert.ok(bare !== undefined);
  assert.equal(landingResultForDisplay(request(), late, bare), late);
  assert.equal(landingResultForDisplay(home, late, undefined), late);
  const unaffected: readonly Parameters<typeof landingResultForDisplay>[1][] = [
    { status: 'blocked', reason: 'Required CI failed.' },
    { status: 'verified', reason: 'Review holds.' },
    { status: 'unconfirmed', reason: 'GitHub did not confirm the merge.' },
    { status: 'queued', reason: 'Queued.', baseRefName: 'main', headRefOid: HEAD },
  ];
  for (const result of unaffected) {
    assert.equal(landingResultForDisplay(home, result, recovery), result, result.status);
  }
});

test('other blockers, modes and unresolvable reviews get no budget recovery', () => {
  const others: readonly (readonly [string, Partial<RecoveryInput>])[] = [
    ['no budget block', { budget: undefined }],
    ['valid budget', { budget: { kind: 'valid', budgetCurrent: async () => true } }],
    ['candidate failure', { budget: { kind: 'blocked', reason: 'Candidate unavailable.', receiptOnly: false } }],
    ['other landing refusal', { budget: undefined, result: { status: 'blocked', reason: 'The test-budget receipt is missing.' } }],
    ['stack mode', { mode: 'stack' }],
    ['branch instead of a PR number', { prNumber: Number.NaN, reviewRef: 'feature' }],
    ['review that is not recorded for the PR', { reviewRef: 'work:task-1' }],
  ];
  for (const [name, change] of others) {
    assert.equal(landingBudgetRecovery(request([], 'main'), { ...missing, ...change }), undefined, name);
  }
  for (const flag of ['risk-auto', 'auto-merge', 'merge-queue']) {
    assert.equal(landingBudgetRecovery(request([flag], 'main'), missing), undefined, flag);
  }
});

test('a budget refused before its receipt is read is not a receipt-only block', async () => {
  const origin: PackOrigin = { packId: 'test-pack', scope: 'org', source: '/trusted/pack' };
  const budget = await assessLandingBudget({
    repoRoot: '/fixture', cacheRoot: '/fixture-cache', baseSha: BASE, headSha: HEAD, trunkSha: TRUNK,
    ownerId: 'Builder', verifierId: 'builder',
    policy: {
      policyPreset: 'standard', tests: { unit: { command: 'node --test', origin } },
      testBudget: {
        version: 1, enforce: 'locked', origins: [origin],
        modes: { unit: { adapter: 'node-test', require: { cases: 'observed' }, origins: [origin], locked: true } },
      },
    },
  });
  assert.ok(budget.kind === 'blocked');
  assert.equal(budget.receiptOnly, false);
  assert.equal(landingBudgetRecovery(request(), { ...missing, budget }), undefined);
});

test('a receipt that becomes invalid after CI gets the same recovery and a pinned reason', async () => {
  const answers: readonly LocalStateCheck[] = [async () => false, async () => { throw new Error('unreadable'); }];
  for (const answer of answers) {
    const result = await landAfterCi(answer);
    assert.ok(result.status === 'blocked', result.reason);
    assert.equal(result.blocker, 'test-budget-receipt');
    assert.ok(result.reason.includes(`svega pr verify-budget --pr 42 --head ${HEAD} --trunk ${TRUNK}`));
    const recovery = landingBudgetRecovery(request([], 'main'), {
      ...missing, budget: { kind: 'valid', budgetCurrent: answer }, result, target: PR,
    });
    assert.deepEqual(recovery?.budgetRecovery, { cwd: CWD, verify: verifyArgs('main'), check: [...PR, '--trunk', 'main'] });
  }
});

test('an exception that expires while the budget becomes invalid is not a budget-only block', async (t) => {
  const expiresAt = '2020-01-02T01:00:00.000Z';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2020-01-02T00:30:00.000Z') });
  const result = await landAfterCi(async () => {
    t.mock.timers.setTime(Date.parse(expiresAt));
    return false;
  }, expiresAt);
  assert.ok(result.status === 'blocked', result.reason);
  assert.match(result.reason, /policy exception is expired/i);
  assert.equal(result.blocker, undefined);
  assert.equal(landingBudgetRecovery(request(), { ...missing, budget: undefined, result }), undefined);
});
