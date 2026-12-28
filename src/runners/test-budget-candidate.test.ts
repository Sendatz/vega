import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { checkReviewedCandidate, issueReviewedCandidate, type FeaturePatch, type IssueRequest } from '../cli-features.js';
import { prepareLandingConfirmation } from '../cli-landing-confirmation.js';
import { initCommittedGitRepo } from '../cli-test-runner.test.fixture.js';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from '../core/git.js';
import { evaluateLandingGuard } from '../core/landing-guard.js';
import {
  computeDeltaFingerprint, computeGitPatchId, computeVerdictReceiptDigest, signReceiptDigest,
} from '../core/verdict-ledger.js';
import type { PackOrigin, ResolvedPolicySet, VerdictRecord, WorkItem } from '../types.js';
import { checkCandidateTestBudget, issueCandidateTestBudget } from './test-budget-candidate.js';

const SIGNING_KEY = 'candidate-budget-test-signing-key';
const TRUSTED_ORIGIN: PackOrigin = { packId: 'test-pack', scope: 'org', source: '/trusted/pack' };

function strictObservedPolicy(): Pick<ResolvedPolicySet, 'policyPreset' | 'testBudget' | 'tests'> {
  return {
    policyPreset: 'standard',
    tests: {
      unit: {
        command: 'node --test',
        origin: TRUSTED_ORIGIN,
      },
    },
    testBudget: {
      version: 1,
      enforce: 'locked',
      origins: [TRUSTED_ORIGIN],
      modes: {
        unit: {
          adapter: 'node-test',
          existingCases: 'capped',
          require: {
            cases: 'observed',
            spawnAttempts: 'observed',
            workerStarts: 'observed',
            realTimerRequests: 'observed',
            requestedDelayMs: 'observed',
            blockingWaits: 'observed',
            networkAttempts: 'observed',
          },
          unit: {
            cases: 16,
            sourceBytes: 65_536,
            spawnAttempts: 0,
            workerStarts: 0,
            realTimerRequests: 0,
            requestedDelayMs: 0,
            blockingWaits: 0,
            networkAttempts: 0,
          },
          suite: {
            units: 64,
            cases: 256,
            sourceBytes: 1_048_576,
          },
          origins: [TRUSTED_ORIGIN],
          locked: true,
        },
      },
    },
  };
}

async function createCandidateFixture(t: TestContext, initialFiles: Readonly<Record<string, string>>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'svega-cand-budget-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const cache = join(root, 'cache');
  const holds = join(root, 'holds');
  await Promise.all([mkdir(repo), mkdir(cache), mkdir(holds)]);
  initCommittedGitRepo(repo, initialFiles, 'Trunk commit');
  const trunkSha = tryResolveLooseHeadSync(repo);
  assert.ok(trunkSha !== undefined);
  return { root, repo, cache, holds, trunkSha };
}

function createBranchAndCommit(repo: string, branch: string, files: Readonly<Record<string, string>>, message: string): string {
  execFileSync('git', ['checkout', '-q', '-b', branch], { cwd: repo });
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(repo, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content);
  }
  const fastSha = tryCommitAllLooseSync(repo, { message });
  if (fastSha !== undefined) return fastSha;
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', message], { cwd: repo });
  const head = tryResolveLooseHeadSync(repo);
  assert.ok(head !== undefined);
  return head;
}

test('T -> C candidate comparison blocks helper-only regressions even when test files are untouched and keeps worktree clean', async (t) => {
  const { repo, cache, trunkSha } = await createCandidateFixture(t, {
    'package.json': JSON.stringify({ name: 'helper-regression-fixture', type: 'module' }),
    'src/helper.mjs': [
      'export function computeValue(x) {',
      '  return x * 2;',
      '}',
      '',
    ].join('\n'),
    'src/calc.test.mjs': [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { computeValue } from "./helper.mjs";',
      'test("doubles input", () => {',
      '  assert.equal(computeValue(21), 42);',
      '});',
      '',
    ].join('\n'),
  });

  const headSha = createBranchAndCommit(repo, 'topic-helper-timer', {
    'src/helper.mjs': [
      'export function computeValue(x) {',
      '  setTimeout(() => {}, 25).unref();',
      '  return x * 2;',
      '}',
      '',
    ].join('\n'),
  }, 'Add sneaky unref timer inside shared helper only');

  const diffNames = execFileSync('git', ['diff', '--name-only', `${trunkSha}..${headSha}`], { cwd: repo, encoding: 'utf8' }).trim();
  assert.equal(diffNames, 'src/helper.mjs');

  const outcome = await issueCandidateTestBudget({
    repoRoot: repo,
    cacheRoot: cache,
    baseSha: trunkSha,
    headSha,
    trunkSha,
    ownerId: 'Builder',
    verifierId: 'Reviewer',
    signingKey: SIGNING_KEY,
    requireSignature: true,
    policy: strictObservedPolicy(),
  });

  assert.equal(outcome.valid, false);
  assert.equal(outcome.receipt, undefined);
  const joinedReasons = outcome.reasons.join('\n');
  assert.match(joinedReasons, /unit\/src\/calc\.test\.mjs regressed realTimerRequests: base 0, observed 1, allowed 0/);
  assert.match(joinedReasons, /first request at src\/helper\.mjs:2/);

  const statusAfter = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: repo, encoding: 'utf8' }).trim();
  assert.equal(statusAfter, '');
});

test('cold and warm trunk baseline caches agree, allow monotone legacy debt reduction, and invalidate on trunk drift', async (t) => {
  const { repo, cache, trunkSha } = await createCandidateFixture(t, {
    'package.json': JSON.stringify({ name: 'legacy-ratchet-fixture', type: 'module' }),
    'src/legacy.test.mjs': [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'test("legacy unit with 1 existing timer", () => {',
      '  const h = setTimeout(() => {}, 5);',
      '  clearTimeout(h);',
      '  assert.equal(1, 1);',
      '});',
      '',
    ].join('\n'),
  });

  const headKeepDebt = createBranchAndCommit(repo, 'topic-keep-legacy', {
    'src/feature.mjs': 'export const ok = true;\n',
    'src/new.test.mjs': [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { ok } from "./feature.mjs";',
      'test("new unit stays zero-timer", () => { assert.equal(ok, true); });',
      '',
    ].join('\n'),
  }, 'Add clean new unit alongside untouched legacy unit');

  const policy = strictObservedPolicy();
  const cold = await issueCandidateTestBudget({
    repoRoot: repo,
    cacheRoot: cache,
    baseSha: trunkSha,
    headSha: headKeepDebt,
    trunkSha,
    ownerId: 'Builder',
    verifierId: 'Reviewer',
    signingKey: SIGNING_KEY,
    requireSignature: true,
    policy,
  });
  assert.equal(cold.valid, true, cold.reasons.join('\n'));
  assert.deepEqual(cold.baselineCacheHits, []);
  assert.ok(cold.receipt !== undefined);

  const warm = await issueCandidateTestBudget({
    repoRoot: repo,
    cacheRoot: cache,
    baseSha: trunkSha,
    headSha: headKeepDebt,
    trunkSha,
    ownerId: 'Builder',
    verifierId: 'Reviewer',
    signingKey: SIGNING_KEY,
    requireSignature: true,
    policy,
  });
  assert.equal(warm.valid, true, warm.reasons.join('\n'));
  assert.deepEqual(warm.baselineCacheHits, ['unit']);
  assert.equal(warm.receipt?.receiptDigest, cold.receipt.receiptDigest);
  assert.equal(warm.receipt?.modes.unit?.evidenceDigest, cold.receipt.modes.unit?.evidenceDigest);

  const verified = await checkCandidateTestBudget({
    repoRoot: repo,
    cacheRoot: cache,
    baseSha: trunkSha,
    headSha: headKeepDebt,
    trunkSha,
    ownerId: 'Builder',
    verifierId: 'Reviewer',
    signingKey: SIGNING_KEY,
    requireSignature: true,
    policy,
  });
  assert.equal(verified.valid, true, verified.reasons.join('\n'));

  execFileSync('git', ['checkout', '-q', 'main'], { cwd: repo });
  await writeFile(join(repo, 'README.md'), '# Updated on main\n');
  const driftedTrunkSha = tryCommitAllLooseSync(repo, { message: 'Advance trunk' }) ?? (() => {
    execFileSync('git', ['add', 'README.md'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'Advance trunk']);
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  })();

  const staleCheck = await checkCandidateTestBudget({
    repoRoot: repo,
    cacheRoot: cache,
    baseSha: trunkSha,
    headSha: headKeepDebt,
    trunkSha: driftedTrunkSha,
    ownerId: 'Builder',
    verifierId: 'Reviewer',
    signingKey: SIGNING_KEY,
    requireSignature: true,
    policy,
  });
  assert.equal(staleCheck.valid, false);
});

test('budget-only reviewed candidate admission, prepareLandingConfirmation, and evaluateLandingGuard work without featureMap', async (t) => {
  const { repo, cache, holds, trunkSha } = await createCandidateFixture(t, {
    'package.json': JSON.stringify({ name: 'budget-only-landing', type: 'module' }),
    'src/math.mjs': 'export const add = (a, b) => a + b;\n',
    'src/math.test.mjs': [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { add } from "./math.mjs";',
      'test("adds numbers", () => { assert.equal(add(1, 2), 3); });',
      '',
    ].join('\n'),
  });

  const headSha = createBranchAndCommit(repo, 'reviewed-topic', {
    'src/math.mjs': 'export const add = (a, b) => a + b;\nexport const sub = (a, b) => a - b;\n',
    'src/math.test.mjs': [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { add, sub } from "./math.mjs";',
      'test("adds numbers", () => { assert.equal(add(1, 2), 3); });',
      'test("subtracts numbers", () => { assert.equal(sub(5, 2), 3); });',
      '',
    ].join('\n'),
  }, 'Add sub with fast deterministic test');

  const prNumber = 687;
  const patchId = await computeGitPatchId(repo, trunkSha, headSha);
  const deltaFingerprint = await computeDeltaFingerprint(repo, trunkSha, headSha);
  const policyHash = 'c'.repeat(64);

  const draftRecord: VerdictRecord = {
    prRef: String(prNumber),
    baseSha: trunkSha,
    headSha,
    patchId,
    deltaFingerprint,
    policyHash,
    ownerId: 'Owner',
    verifierId: 'Reviewer',
    decision: 'pass',
    summary: 'Reviewed deterministic addition',
    liveEvidence: ['svega test --mode unit passed'],
    gateSummary: 'tsc:pass, test:unit:pass',
    gateLoosening: [],
    recordedAt: '2026-12-18T10:00:00.000Z',
  };
  const verdictDigest = computeVerdictReceiptDigest(draftRecord);
  const signedVerdict: VerdictRecord = {
    ...draftRecord,
    receiptDigest: verdictDigest,
    signature: signReceiptDigest(verdictDigest, SIGNING_KEY),
  };

  const item: WorkItem = {
    id: 'task-1',
    title: 'Add sub',
    kind: 'change',
    stage: 'review-passed',
    ownerId: 'Owner',
    binding: { ownership: 'external', worktreeRoot: repo, branch: 'reviewed-topic', baseRef: 'main', baseSha: trunkSha },
    pr: prNumber,
    rebases: 0,
    failedVerdicts: 0,
    reproAttempts: 0,
    gate: {
      headSha,
      treeSha: execFileSync('git', ['rev-parse', `${headSha}^{tree}`], { cwd: repo, encoding: 'utf8' }).trim(),
      baseSha: trunkSha,
      policyHash,
      summary: 'test:unit:pass',
      checks: [],
      ranAt: draftRecord.recordedAt,
    },
    verdict: {
      prRef: String(prNumber),
      verifierId: 'Reviewer',
      decision: 'pass',
      headSha,
      patchId,
      recordedAt: draftRecord.recordedAt,
    },
    createdAt: draftRecord.recordedAt,
    updatedAt: draftRecord.recordedAt,
    history: [],
  };

  const policy = strictObservedPolicy();
  const env: NodeJS.ProcessEnv = {
    SVEGA_PR_NUMBER: String(prNumber),
    SVEGA_PR_HEAD_SHA: headSha,
    SVEGA_VERIFIER_SIGNING_KEY: SIGNING_KEY,
    SVEGA_AUTHORIZED_VERIFIERS: 'Reviewer',
  };

  const loadPatch = async (rec: VerdictRecord): Promise<FeaturePatch & { readonly protectedPaths: ResolvedPolicySet['protectedPaths'] }> => ({
    baseSha: rec.baseSha,
    headSha: rec.headSha,
    patchId: rec.patchId,
    deltaFingerprint: rec.deltaFingerprint ?? '',
    policyHash: rec.policyHash ?? '',
    gateLoosening: rec.gateLoosening,
    authPolicy: { requireSignedReceipts: true },
    featureMap: [],
    drivers: [],
    isTrusted: () => true,
    budgetPolicy: policy,
    protectedPaths: [],
  });

  const issueReq: IssueRequest = {
    repoRoot: repo,
    cacheRoot: cache,
    trunkSha,
    holdDir: holds,
    env,
    prNumber,
    caller: 'Reviewer',
    headSha,
    records: [signedVerdict],
    items: [item],
  };

  const beforeIssue = await checkReviewedCandidate(
    { repoRoot: repo, cacheRoot: cache, trunkSha, holdDir: holds, env, prNumber, headSha, records: [signedVerdict], items: [item] },
    loadPatch,
  );
  assert.equal(beforeIssue.valid, false);
  assert.equal(beforeIssue.eligible, false);

  const guardRule = {
    enabled: true,
    enforce: 'locked' as const,
    branches: ['main'],
    origin: TRUSTED_ORIGIN,
  };
  const verifyCallback = async (target: { readonly baseSha: string; readonly headSha: string; readonly trunkSha: string; readonly record: VerdictRecord }) => {
    const check = await checkCandidateTestBudget({
      repoRoot: repo,
      cacheRoot: cache,
      baseSha: target.baseSha,
      headSha: target.headSha,
      trunkSha: target.trunkSha,
      ownerId: target.record.ownerId,
      verifierId: target.record.verifierId,
      signingKey: SIGNING_KEY,
      requireSignature: true,
      policy,
    });
    return check.valid && check.receipt !== undefined
      ? { valid: true as const, receiptDigest: check.receipt.receiptDigest }
      : { valid: false as const, reason: check.reasons.join(' ') };
  };

  const evaluateGuard = () => evaluateLandingGuard({
    intent: { kind: 'pr-merge', selector: { type: 'number', number: prNumber } },
    repoRoot: repo,
    rule: guardRule,
    ledger: [signedVerdict],
    workItems: [item],
    policyHash,
    authPolicy: { verifierSigningKey: SIGNING_KEY, authorizedVerifiers: ['Reviewer'], requireSignedReceipts: true },
    resolvePullRequest: async () => ({ number: prNumber, headBranch: 'reviewed-topic', baseBranch: 'main', headSha }),
    verifyTestBudget: verifyCallback,
    deadlineMs: 5_000,
  });

  const guardBefore = await evaluateGuard();
  assert.equal(guardBefore.action, 'block');
  if (guardBefore.action === 'block') {
    assert.match(guardBefore.reason, /requires a passing candidate test-budget receipt/);
  }

  const issued = await issueReviewedCandidate(issueReq, loadPatch);
  assert.equal(issued.valid, true, issued.reasons.join('\n'));
  assert.ok(issued.testBudgetDigest !== undefined);
  assert.ok(issued.receiptPath !== undefined);

  const afterIssue = await checkReviewedCandidate(
    { repoRoot: repo, cacheRoot: cache, trunkSha, holdDir: holds, env, prNumber, headSha, records: [signedVerdict], items: [item] },
    loadPatch,
  );
  assert.equal(afterIssue.valid, true, afterIssue.reasons.join('\n'));
  assert.equal(afterIssue.eligible, false);
  assert.deepEqual(afterIssue.reasons, ['no-required-features']);
  assert.equal(afterIssue.testBudgetDigest, issued.testBudgetDigest);

  const prepareConfirmation = () => prepareLandingConfirmation({
    repoRoot: repo,
    prNumber,
    headSha,
    trunkSha,
    mergeQueue: false,
    env,
    readCandidate: () => checkReviewedCandidate(
      { repoRoot: repo, cacheRoot: cache, trunkSha, holdDir: holds, env, prNumber, headSha, records: [signedVerdict], items: [item] },
      loadPatch,
    ),
  });
  await assert.rejects(prepareConfirmation(), /Reviewed candidate confirmation could not be prepared/);

  const guardAfter = await evaluateGuard();
  assert.equal(guardAfter.action, 'allow');

  await rm(issued.receiptPath);
  const afterRemoval = await checkReviewedCandidate(
    { repoRoot: repo, cacheRoot: cache, trunkSha, holdDir: holds, env, prNumber, headSha, records: [signedVerdict], items: [item] },
    loadPatch,
  );
  assert.equal(afterRemoval.valid, false);
  assert.equal(afterRemoval.eligible, false);
  assert.deepEqual(afterRemoval.reasons, [
    'Stored test-budget receipt is missing or malformed.',
    'evidence-unverified',
    'no-required-features',
  ]);
  await assert.rejects(prepareConfirmation(), /Reviewed candidate confirmation could not be prepared/);

  const guardRemoved = await evaluateGuard();
  assert.equal(guardRemoved.action, 'block');
  if (guardRemoved.action === 'block') {
    assert.match(guardRemoved.reason, /requires a passing candidate test-budget receipt/);
  }
});
