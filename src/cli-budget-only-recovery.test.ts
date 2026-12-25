import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  checkReviewedCandidate, issueReviewedCandidate, type FeaturePatch, type TestBudgetCandidatePolicy,
} from './cli-features.js';
import { runCliLanding } from './cli-landing-admission.js';
import { hermeticGitEnv, initCommittedGitRepo } from './cli-test-runner.test.fixture.js';
import { recordAutomationHold, resolveAutomationHold } from './core/automation-hold.js';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from './core/git.js';
import type { LandingExecutor } from './core/landing.js';
import { isLandingPrView, isLandingRepoView } from './core/landing-view.test.fixture.js';
import { repositoryQueueFixture, requiredCiFixture } from './core/required-ci.test.fixture.js';
import { withAmbientEnv } from './core/signing-env.js';
import {
  computeDeltaFingerprint, computeGitPatchId, computeVerdictReceiptDigest, signReceiptDigest,
} from './core/verdict-ledger.js';
import { issueCandidateTestBudget } from './runners/test-budget-candidate.js';
import type { PackOrigin, ResolvedPolicySet, VerdictRecord } from './types.js';

const KEY = 'synthetic-recovery-key';
const people = { ownerId: 'builder', verifierId: 'reviewer' };
const origin: PackOrigin = { packId: 'test-pack', scope: 'org', source: '/synthetic/pack' };
const policy: TestBudgetCandidatePolicy = {
  policyPreset: 'standard', tests: {},
  testBudget: {
    version: 1, enforce: 'locked', origins: [origin],
    modes: { unit: { adapter: 'generic', origins: [origin], locked: true } },
  },
};

async function budgetOnlyCandidate(root: string) {
  const [repoRoot, cacheRoot, holdDir, driverLog] = [join(root, 'repo'), join(root, 'cache'), join(root, 'holds'), join(root, 'driver')];
  initCommittedGitRepo(repoRoot, { 'app.js': 'export const app = 1;\n' }, 'trunk');
  const trunkSha = tryResolveLooseHeadSync(repoRoot);
  writeFileSync(join(repoRoot, 'app.test.js'), "require('node:test')('app', () => {});\n");
  const headSha = tryCommitAllLooseSync(repoRoot, { message: 'cover app' });
  assert.ok(trunkSha !== undefined && headSha !== undefined);

  const reviewed = {
    baseSha: trunkSha, headSha, policyHash: 'c'.repeat(64), gateLoosening: [],
    patchId: await computeGitPatchId(repoRoot, trunkSha, headSha),
    deltaFingerprint: await computeDeltaFingerprint(repoRoot, trunkSha, headSha),
  };
  const draft: VerdictRecord = {
    ...reviewed, ...people, prRef: '42', decision: 'pass', summary: 'Synthetic review', liveEvidence: ['synthetic evidence'],
    gateSummary: 'synthetic pass', recordedAt: '2026-01-01T00:00:00.000Z',
  };
  const receiptDigest = computeVerdictReceiptDigest(draft);
  const record: VerdictRecord = { ...draft, receiptDigest, signature: signReceiptDigest(receiptDigest, KEY) };
  const patch: FeaturePatch & { readonly protectedPaths: ResolvedPolicySet['protectedPaths'] } = {
    ...reviewed, authPolicy: { requireSignedReceipts: true }, featureMap: [], protectedPaths: [], budgetPolicy: policy,
    drivers: [{ id: 'smoke', kind: 'cli', exercise: `printf run >> '${driverLog}'`, origin }],
    isTrusted: () => true,
  };
  const request = {
    repoRoot, cacheRoot, holdDir, trunkSha, headSha, prNumber: 42, records: [record], items: [],
    env: {
      SVEGA_PR_NUMBER: '42', SVEGA_PR_HEAD_SHA: headSha,
      SVEGA_VERIFIER_SIGNING_KEY: KEY, SVEGA_AUTHORIZED_VERIFIERS: people.verifierId,
    },
  };
  const target = { repo: 'owner/repo', branch: 'main', head: headSha, trunk: trunkSha };

  return {
    driverLog,
    merges: [
      `pr merge 42 --squash --match-head-commit ${headSha}`,
      `pr merge 42 --squash --auto --match-head-commit ${headSha}`,
    ],
    hold: (featureId: string) => recordAutomationHold(holdDir, {
      featureId, revision: trunkSha, reason: 'ci', policyDigest: 'd'.repeat(64),
    }),
    resolve: ({ id }: { readonly id: string }) => resolveAutomationHold(holdDir, id, 'operator', 'synthetic recovery'),
    issue: (whileLoading: () => Promise<void> = async () => undefined) =>
      issueReviewedCandidate({ ...request, caller: people.verifierId }, async () => {
        await whileLoading();
        return patch;
      }),
    issueManually: () => issueCandidateTestBudget({
      ...people, repoRoot, cacheRoot, baseSha: trunkSha, headSha, trunkSha, signingKey: KEY, requireSignature: true, policy,
    }),
    land: async () => {
      const candidate = await checkReviewedCandidate(request, async () => patch);
      const writes: string[] = [];
      for (const mergeQueue of [false, true]) {
        let merged = false;
        const answer = (args: readonly string[]): unknown => {
          if (isLandingRepoView(args)) {
            return { defaultBranchRef: { name: 'main', target: { oid: trunkSha } }, nameWithOwner: target.repo };
          }
          if (isLandingPrView(args, 42, ['before', 'after', 'auto'])) {
            return {
              state: merged ? 'MERGED' : 'OPEN', mergedAt: merged ? '2026-01-01T00:00:00Z' : null, baseRefName: 'main',
              headRefOid: headSha, baseRefOid: trunkSha, mergeCommit: merged ? { oid: 'e'.repeat(40) } : null,
            };
          }
          if (args[0] === 'pr' && args[1] === 'merge') {
            merged = true;
            writes.push(args.join(' '));
            return {};
          }
          return requiredCiFixture(args, target) ?? repositoryQueueFixture(args, target);
        };
        const executor: LandingExecutor = async (_command, args) => ({ stdout: JSON.stringify(answer(args)) });
        await runCliLanding({
          repoRoot, prNumber: 42, mode: 'full', action: 'merge', mergeQueue, riskAutoOnly: true, riskVerdict: candidate.risk,
          impact: {
            action: 'merge', reasons: [], overlappingFiles: [], lockfileChangedOnBoth: false, callerFilesChanged: [],
            carriedByPatchId: false, evaluatedRefs: { head: headSha, trunk: trunkSha },
          },
          env: { SVEGA_MERGE_GROUP_SHA: headSha, SVEGA_MERGE_GROUP_BASE_SHA: trunkSha },
          executor, readCandidate: async () => candidate,
        });
      }
      return { valid: candidate.valid, reasons: candidate.reasons, writes };
    },
  };
}

test('resolved global and release holds block direct and queued landings until verify-features issues again', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-budget-recovery-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await withAmbientEnv({ ...process.env, ...hermeticGitEnv }, async () => {
    const { driverLog, merges, hold, resolve, issue, issueManually, land } = await budgetOnlyCandidate(root);
    const allowed = { valid: true, reasons: [], writes: merges };
    const blocked = {
      valid: false, writes: [],
      reasons: [
        'This budget receipt does not cover the resolved global and release holds. '
        + 'Its check started before a hold was resolved or came from svega pr verify-budget. '
        + 'Run svega pr verify-features --pr 42 --by <reviewer> before an unattended landing.',
        'evidence-unverified',
      ],
    };

    const ordinary = await issue();
    await resolve(await hold('docs'));
    assert.deepEqual(await land(), allowed, 'an unrelated resolution');

    await resolve(await hold('*'));
    assert.deepEqual(await land(), blocked, 'a receipt issued before the global resolution');

    const release = await hold('@release');
    const late = await issue(() => resolve(release));
    assert.equal(late.valid, true, late.reasons.join('\n'));
    assert.deepEqual(await land(), blocked, 'an issuance that started before the release resolution');

    const manual = await issueManually();
    assert.equal(manual.valid, true, manual.reasons.join('\n'));
    assert.equal(manual.receipt?.receiptDigest, ordinary.testBudgetDigest);
    assert.deepEqual(await land(), blocked, 'a manual receipt');

    const recovered = await issue();
    assert.equal(new Set([ordinary, late, recovered].map(({ testBudgetDigest }) => testBudgetDigest)).size, 3);
    assert.deepEqual(await land(), allowed, 'a receipt issued after both resolutions');

    const replacement = await issueManually();
    assert.equal(replacement.valid, true, replacement.reasons.join('\n'));
    assert.equal(replacement.receipt?.receiptDigest, ordinary.testBudgetDigest);
    assert.deepEqual(await land(), blocked, 'a manual receipt issued after both resolutions that replaced a current one');

    const reissued = await issue();
    assert.equal(reissued.testBudgetDigest, recovered.testBudgetDigest);
    assert.deepEqual(await land(), allowed, 'verify-features run again after the manual receipt');
    assert.equal(existsSync(driverLog), false);
  });
});
