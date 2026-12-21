import assert from 'node:assert/strict';

import { createHash } from 'node:crypto';

import { access } from 'node:fs/promises';

import { join } from 'node:path';

import type { ResolvedPolicySet, VerdictRecord, WorkItem } from './types.js';

import { computeDeltaFingerprint, computeGitPatchId, computeVerdictReceiptDigest, signReceiptDigest } from './core/verdict-ledger.js';

import { type FeaturePatch, type IssueRequest } from './cli-features.js';

import type { LandingRiskVerdict } from './core/risk-policy.js';

import type { VerifiedCandidateResult } from './runners/verified-candidate.js';

import { fixture, git, signingKey } from './runners/verified-candidate.test.fixture.js';

export type ReviewedReload = (input: Omit<IssueRequest, 'caller'>, loadPatch: (
  record: VerdictRecord,
) => Promise<FeaturePatch & { readonly protectedPaths: ResolvedPolicySet['protectedPaths'] }>) => Promise<
  VerifiedCandidateResult & { readonly risk: LandingRiskVerdict; readonly eligible: boolean; readonly confirmationDigest: string }
>;

export async function reviewedCandidateChecker(): Promise<ReviewedReload> {
  const features = await import('./cli-features.js');
  const check = Reflect.get(features, 'checkReviewedCandidate');
  assert.equal(typeof check, 'function', 'checkReviewedCandidate is not exported');
  return check as ReviewedReload;
}

export const reviewer = 'Reviewer';

export const prNumber = 599;

export async function signedRecord(repoRoot: string, baseSha: string, headSha: string, prRef = 'work:task-599'): Promise<VerdictRecord> {
  const patchId = await computeGitPatchId(repoRoot, baseSha, headSha);
  const deltaFingerprint = await computeDeltaFingerprint(repoRoot, baseSha, headSha);
  const record: VerdictRecord = {
    prRef, headSha, baseSha, patchId, deltaFingerprint, policyHash: 'policy-599', ownerId: 'Owner',
    verifierId: reviewer, decision: 'pass', summary: 'Reviewed synthetic patch', liveEvidence: ['synthetic'],
    gateSummary: 'synthetic pass', gateLoosening: [], recordedAt: '2026-12-15T00:00:00.000Z',
  };
  const receiptDigest = computeVerdictReceiptDigest(record);
  return { ...record, receiptDigest, signature: signReceiptDigest(receiptDigest, signingKey) };
}

export function workItem(root: string, verdict: VerdictRecord): WorkItem {
  return {
    id: 'task-599', title: 'synthetic reviewed issue', kind: 'change', stage: 'review-passed', ownerId: 'Owner',
    binding: { ownership: 'external', worktreeRoot: root, branch: 'reviewed-topic', baseRef: 'main', baseSha: verdict.baseSha },
    pr: prNumber, rebases: 0, failedVerdicts: 0, reproAttempts: 0,
    gate: { headSha: verdict.headSha, treeSha: 'tree', baseSha: verdict.baseSha, policyHash: 'policy', summary: 'passed', checks: [], ranAt: verdict.recordedAt },
    createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z', history: [],
    verdict: {
      prRef: verdict.prRef, verifierId: verdict.verifierId, decision: 'pass', headSha: verdict.headSha,
      patchId: verdict.patchId, recordedAt: verdict.recordedAt,
    },
  };
}

export function bugItem(root: string, baseSha: string): WorkItem {
  return {
    id: 'same-pr-bug', title: 'synthetic same PR bug', kind: 'bug', stage: 'created', ownerId: 'Owner',
    binding: { ownership: 'external', worktreeRoot: root, branch: 'reviewed-topic', baseRef: 'main', baseSha },
    pr: prNumber, rebases: 0, failedVerdicts: 0, reproAttempts: 0,
    createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z', history: [],
  };
}

export function request(options: Awaited<ReturnType<typeof fixture>>['options'], record: VerdictRecord, items = [workItem(options.repoRoot, record)]): IssueRequest {
  return {
    repoRoot: options.repoRoot, cacheRoot: options.cacheRoot, trunkSha: options.trunkSha,
    holdDir: join(options.cacheRoot, '..', 'holds'),
    env: {
      SVEGA_PR_NUMBER: String(prNumber), SVEGA_PR_HEAD_SHA: options.headSha,
      SVEGA_VERIFIER_SIGNING_KEY: signingKey, SVEGA_AUTHORIZED_VERIFIERS: reviewer,
      SVEGA_UNATTENDED_FEATURES: 'app', SVEGA_AUDIT_PERCENT: '0',
    },
    prNumber, caller: reviewer, headSha: options.headSha, records: [record], items,
  };
}

export function reloadRequest(input: IssueRequest, holdDir = input.holdDir): Omit<IssueRequest, 'caller'> {
  const { repoRoot, env, prNumber, headSha, records, items, cacheRoot, trunkSha } = input;
  return { repoRoot, env, prNumber, headSha, records, items, cacheRoot, trunkSha, holdDir };
}

export async function patchFor(options: Awaited<ReturnType<typeof fixture>>['options'], record: VerdictRecord): Promise<FeaturePatch> {
  return {
    baseSha: record.baseSha, headSha: record.headSha, patchId: record.patchId,
    deltaFingerprint: record.deltaFingerprint ?? '', policyHash: record.policyHash ?? '',
    gateLoosening: record.gateLoosening, authPolicy: { requireSignedReceipts: true },
    featureMap: options.featureMap, drivers: options.drivers, isTrusted: options.isTrusted,
  };
}

export async function checkout(root: string, branch: string): Promise<void> {

  git(root, 'checkout', '-q', branch);

}

export async function hasReceipt(options: Awaited<ReturnType<typeof fixture>>['options']): Promise<boolean> {
  try {
    await access(join(options.cacheRoot, 'verified-candidates', options.headSha, 'receipt.json'));
    return true;
  } catch {
    return false;
  }
}

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export interface StoredCandidateReceipt {
  readonly receipt: {
    readonly body: {
      readonly headSha: string;
      readonly baseSha: string;
      readonly trunkSha: string;
      readonly candidateTreeSha: string;
      readonly ownerId: string;
      readonly verifierId: string;
      readonly policyDigest: string;
      readonly features: readonly {
        readonly featureId: string;
        readonly driverId: string;
        readonly observedSha256: string;
        readonly artifacts: readonly { readonly path: string; readonly sha256: string }[];
      }[];
    };
  };
  readonly observations: readonly {
    readonly featureId: string;
    readonly driverId: string;
    readonly observed: string;
    readonly artifacts: readonly { readonly path: string; readonly ref: string }[];
  }[];
}
