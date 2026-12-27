import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ExceptionTarget, VerdictAuthPolicy, VerdictRecord } from '../types.js';
import { copyDirSync } from './cache.js';
import { tryReadLooseCommitTree } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import {
  evaluateTrunkImpact, executeReviewedLanding, executeSafeLanding, formatLandingReportText,
  type EvaluatedTrunkImpact, type LandingExecutor, type SafeLandingInput,
} from './landing.js';
import { isLandingPrView, isLandingRepoView } from './landing-view.test.fixture.js';
import { requiredCiFixture } from './required-ci.test.fixture.js';
import { withAmbientEnv } from './signing-env.js';
import { exceptionSummary } from './task-exception-text.js';
import { createTaskException } from './task-exception.js';
import { computeVerdictReceiptDigest, signReceiptDigest } from './verdict-ledger.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
};

const SIGNED = '2020-01-02T00:00:00.000Z';
const NOW = '2020-01-02T00:30:00.000Z';
const LAST = '2020-01-02T00:59:59.999Z';
const EXPIRES = '2020-01-02T01:00:00.000Z';
const POLICY = 'e'.repeat(64);
const MERGED = 'd'.repeat(40);
const APP = 'owner/repo';

const auth: VerdictAuthPolicy = {
  rootSigningKey: 'synthetic-root-key', verifierSigningKey: 'synthetic-verifier-key',
  authorizedRoots: ['root-r'], requireSignedReceipts: true,
};

function clock(t: TestContext): void {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(NOW) });
}

let cachedLandingExceptionTpl: {
  readonly repoDir: string;
  readonly base: string;
  readonly baseTree: string;
  readonly head: string;
  readonly moved: string;
  readonly tree: string;
} | undefined;

async function getLandingExceptionTemplate() {
  if (cachedLandingExceptionTpl !== undefined) return cachedLandingExceptionTpl;
  const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-landing-exc-tpl-')));
  process.once('exit', () => {
    try { rmSync(tplRoot, { recursive: true, force: true }); } catch {}
  });
  const repoDir = join(tplRoot, 'repo');
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  const g = (...args: string[]) => {
    const full = ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgSign=false', ...args];
    const fast = tryExecGitSyncInProcess(repoDir, full, isolatedGitEnv);
    assert.ok(fast !== undefined, `Expected in-process git for ${args.join(' ')}`);
    return fast.trim();
  };
  const c = (file: string, content: string) => {
    writeFileSync(join(repoDir, file), content);
    g('add', '.');
    g('commit', '-q', '-m', file);
    return g('rev-parse', 'HEAD');
  };
  g('init', '-q', '-b', 'main');
  const base = c('src/index.ts', 'export const value = 1;\n');
  g('checkout', '-q', '-b', 'change');
  const head = c('src/index.ts', 'export const value = 2;\n');
  g('checkout', '-q', 'main');
  const moved = c('unrelated.md', 'trunk moved\n');
  const [tree, baseTree] = await withAmbientEnv(isolatedGitEnv, () => Promise.all([
    tryReadLooseCommitTree(repoDir, head),
    tryReadLooseCommitTree(repoDir, base),
  ]));
  assert.ok(tree !== undefined && baseTree !== undefined);
  cachedLandingExceptionTpl = { repoDir, base, baseTree, head, moved, tree };
  return cachedLandingExceptionTpl;
}

async function fixture(t: TestContext) {
  const parent = await mkdtemp(join(tmpdir(), 'svega landing ü '));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'a dir ü');
  const tpl = await getLandingExceptionTemplate();
  copyDirSync(tpl.repoDir, root);
  return { root, base: tpl.base, baseTree: tpl.baseTree, head: tpl.head, moved: tpl.moved, tree: tpl.tree };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function record(repo: Fixture, change: Partial<ExceptionTarget> | 'none' = {}): VerdictRecord {
  const plain = {
    prRef: '42', baseSha: repo.base, headSha: repo.head, patchId: 'patch', deltaFingerprint: 'delta', policyHash: POLICY,
    ownerId: 'ana', verifierId: 'ben', decision: 'pass' as const, summary: 'Exercised.', liveEvidence: ['synthetic run'],
    gateSummary: 'tsc:pass', gateLoosening: [], recordedAt: NOW,
  };
  let unsigned: VerdictRecord = plain;
  if (change !== 'none') {
    const exception = createTaskException(
      {
        taskId: 'task-1', ownerId: 'ana', baseSha: repo.base, headSha: repo.head, treeSha: repo.tree,
        policyHash: POLICY, ruleId: 'ts/no-non-null-assertion', file: 'src/index.ts', line: 1, column: 1, ...change,
      },
      { signedBy: 'root-r', reason: 'Checked twice.', proof: 'synthetic proof', expiresAt: EXPIRES },
      auth, SIGNED,
    );
    unsigned = { ...plain, gateSummary: `tsc:pass, ${exceptionSummary(exception)}`, exception };
  }
  const receiptDigest = computeVerdictReceiptDigest(unsigned);
  return { ...unsigned, receiptDigest, signature: signReceiptDigest(receiptDigest, 'synthetic-verifier-key') };
}

function evaluate(repo: Fixture, verdictRecord: VerdictRecord, trunkRef: string): Promise<EvaluatedTrunkImpact> {
  return withAmbientEnv(isolatedGitEnv, () => evaluateTrunkImpact({
    worktreeRoot: repo.root, baseRef: repo.base, headRef: repo.head, trunkRef, rebasedCount: 0, verdictRecord,
    currentHeadSha: repo.head, currentPatchId: 'patch', currentBaseSha: repo.base, currentDeltaFingerprint: 'delta',
    currentPolicyHash: POLICY, authPolicy: auth,
  }));
}

function github(repo: Fixture, onCiRead: () => void = () => {}, rules: readonly { readonly type: string }[] = []) {
  let writes = 0;
  let calls = 0;
  const executor: LandingExecutor = async (command, args) => {
    assert.equal(command, 'gh');
    calls += 1;
    const requiredCi = requiredCiFixture(args, { repo: APP, branch: 'main', head: repo.head, trunk: repo.base });
    if (requiredCi !== undefined) {
      if (args[1] === 'graphql') onCiRead();
      const rulesRead = args[1]?.includes('/rules/branches/') === true;
      return { stdout: JSON.stringify(rulesRead ? [rules] : requiredCi) };
    }
    if (isLandingRepoView(args)) {
      return { stdout: JSON.stringify({ defaultBranchRef: { name: 'main', target: { oid: repo.base } }, nameWithOwner: APP }) };
    }
    if (isLandingPrView(args, 42, ['before', 'after', 'auto'])) {
      return { stdout: JSON.stringify({
        state: writes > 0 ? 'MERGED' : 'OPEN', mergedAt: writes > 0 ? NOW : null, baseRefName: 'main',
        headRefOid: repo.head, baseRefOid: repo.base, mergeCommit: writes > 0 ? { oid: MERGED } : null,
      }) };
    }
    if (args[0] === 'api' && args[1] === 'graphql' && args.includes('qualified=refs/heads/main')) {
      return { stdout: JSON.stringify({ data: { repository: {
        nameWithOwner: APP, ref: { name: 'main', target: { oid: repo.base } }, mergeQueue: null,
      } } }) };
    }
    if (args[0] === 'pr' && args[1] === 'merge') {
      writes += 1;
      return { stdout: '' };
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { executor, calls: () => calls, writes: () => writes };
}

function landing(impact: EvaluatedTrunkImpact, executor: LandingExecutor): SafeLandingInput {
  return { repoRoot: '/fixture', prNumber: 42, mode: 'full', impact, executor };
}

async function authorized(t: TestContext) {
  clock(t);
  const repo = await fixture(t);
  const impact = await evaluate(repo, record(repo), repo.base);
  return { repo, impact };
}

test('the authorized version merges once by a fresh manual landing and reports its expiry', async (t) => {
  const { repo, impact } = await authorized(t);
  assert.equal(impact.action, 'merge', impact.reasons.join(' '));
  assert.deepEqual(impact.evaluatedRefs, { head: repo.head, trunk: repo.base, exceptionExpiresAt: EXPIRES });
  assert.match(formatLandingReportText(impact), /policy exception .*2020-01-02T01:00:00\.000Z/i);
  const output = JSON.stringify(impact);
  for (const secret of ['synthetic-root-key', 'synthetic-verifier-key', 'signature', 'digest', 'synthetic proof']) {
    assert.equal(output.includes(secret), false, secret);
  }
  t.mock.timers.setTime(Date.parse(LAST));
  const fake = github(repo);
  const result = await executeSafeLanding(landing(impact, fake.executor));
  assert.equal(result.status, 'merged', result.reason);
  assert.equal(fake.writes(), 1);
});

test('a moved trunk or another tree requires a fresh review', async (t) => {
  clock(t);
  const repo = await fixture(t);
  for (const [label, verdict, trunk] of [
    ['moved trunk', record(repo), repo.moved],
    ['trunk at head', record(repo), repo.head],
    ['another tree', record(repo, { treeSha: repo.baseTree }), repo.base],
  ] as const) {
    const impact = await evaluate(repo, verdict, trunk);
    assert.equal(impact.action, 'blocked-no-verdict', label);
    assert.equal(impact.evaluatedRefs, undefined, label);
    assert.match(impact.reasons.join(' '), /policy exception.*fresh review/i, label);
  }
});

test('exception evidence is captured before the first await', async (t) => {
  clock(t);
  const repo = await fixture(t);
  const verdict: { -readonly [K in keyof VerdictRecord]: VerdictRecord[K] } = record(repo);
  const pending = evaluate(repo, verdict, repo.base);
  delete verdict.exception;
  Object.assign(verdict, record(repo, 'none'));
  const impact = await pending;
  assert.equal(impact.action, 'merge', impact.reasons.join(' '));
  assert.equal(impact.evaluatedRefs?.exceptionExpiresAt, EXPIRES);
});

test('automatic, queued and reviewed landing never write under an exception', async (t) => {
  const { repo, impact } = await authorized(t);
  const autoMerge = { decision: 'auto-merge', tier: 'low', reasons: [] } as const;
  let confirmations = 0;
  const confirm = async () => {
    confirmations += 1;
    return true;
  };
  for (const [label, land] of [
    ['risk auto', (input: SafeLandingInput) => executeSafeLanding({ ...input, riskAutoOnly: true, riskVerdict: autoMerge })],
    ['queue', (input: SafeLandingInput) => executeSafeLanding({ ...input, mergeQueue: true })],
    ['queue dry run', (input: SafeLandingInput) => executeSafeLanding({ ...input, mergeQueue: true, dryRun: true })],
    ['reviewed', (input: SafeLandingInput) => executeReviewedLanding(input, confirm)],
  ] as const) {
    const fake = github(repo);
    const result = await land(landing(impact, fake.executor));
    assert.equal(result.status, 'blocked', label);
    assert.match(result.reason, /policy exception.*manual/i, label);
    assert.equal(fake.writes(), 0, label);
    assert.equal(fake.calls(), 0, label);
  }
  assert.equal(confirmations, 0);
});

test('an expired or malformed expiry blocks before any call', async (t) => {
  const { repo, impact } = await authorized(t);
  const refs = { head: repo.head, trunk: repo.base };
  t.mock.timers.setTime(Date.parse(EXPIRES));
  for (const exceptionExpiresAt of [
    EXPIRES, '', 'tomorrow', '2030', '2030-01-01', '2030-02-30T00:00:00.000Z', '2030-01-01T00:00:00+00:00',
  ]) {
    const fake = github(repo);
    const changed = { ...impact, evaluatedRefs: { ...refs, exceptionExpiresAt } };
    const result = await executeSafeLanding(landing(changed, fake.executor));
    assert.equal(result.status, 'blocked', exceptionExpiresAt);
    assert.match(result.reason, /policy exception.*expired/i, exceptionExpiresAt);
    assert.equal(fake.calls(), 0, exceptionExpiresAt);
  }
});

test('an exception that expires while CI is read is never written', async (t) => {
  const { repo, impact } = await authorized(t);
  let ciReads = 0;
  const fake = github(repo, () => {
    ciReads += 1;
    t.mock.timers.setTime(Date.parse(EXPIRES));
  });
  const result = await executeSafeLanding(landing(impact, fake.executor));
  assert.equal(ciReads, 1);
  assert.equal(result.status, 'blocked', result.reason);
  assert.match(result.reason, /policy exception.*expired/i);
  assert.equal(fake.writes(), 0);
});

test('a verdict without an exception keeps its refs and can still be auto-merged', async (t) => {
  clock(t);
  const repo = await fixture(t);
  const impact = await evaluate(repo, record(repo, 'none'), repo.base);
  assert.deepEqual(impact.evaluatedRefs, { head: repo.head, trunk: repo.base });
  assert.equal((await evaluate(repo, record(repo, 'none'), repo.moved)).action, 'merge');
  const fake = github(repo);
  const result = await executeSafeLanding({
    ...landing(impact, fake.executor), riskAutoOnly: true,
    riskVerdict: { decision: 'auto-merge', tier: 'low', reasons: [] },
  });
  assert.equal(result.status, 'merged', result.reason);
  assert.equal(fake.writes(), 1);
});

test('a merge queue on the target branch blocks a manual landing under an exception before any write', async (t) => {
  const { repo, impact } = await authorized(t);
  const fake = github(repo, undefined, [{ type: 'merge_queue' }]);
  const result = await executeSafeLanding(landing(impact, fake.executor));
  assert.equal(result.status, 'blocked', result.reason);
  assert.match(result.reason, /policy exception.*merge queue/i);
  assert.equal(fake.writes(), 0);
});

test('a merge queue on the target branch keeps the ordinary manual write without an exception', async (t) => {
  clock(t);
  const repo = await fixture(t);
  const impact = await evaluate(repo, record(repo, 'none'), repo.base);
  const fake = github(repo, undefined, [{ type: 'merge_queue' }]);
  const result = await executeSafeLanding(landing(impact, fake.executor));
  assert.equal(result.status, 'merged', result.reason);
  assert.equal(fake.writes(), 1);
});
