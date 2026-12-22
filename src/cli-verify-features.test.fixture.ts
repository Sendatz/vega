import assert from 'node:assert/strict';

import { createHash } from 'node:crypto';

import { access, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import type { ResolvedPolicySet, VerdictRecord, WorkItem } from './types.js';

import { computeDeltaFingerprint, computeGitPatchId, computeVerdictReceiptDigest, signReceiptDigest } from './core/verdict-ledger.js';

import { type FeaturePatch, type IssueRequest } from './cli-features.js';

import type { LandingRiskVerdict } from './core/risk-policy.js';

import type { VerifiedCandidateResult } from './runners/verified-candidate.js';

import { fixture, git, signingKey, type Driver } from './runners/verified-candidate.test.fixture.js';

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

export async function samePrBugFixture(
  mode: 'missing-candidate-artifact' | 'different-base-failure' | 'baseline-teardown-failure' | 'matching-baseline',
) {
  const value = await fixture();
  await checkout(value.root, 'reviewed-topic');
  const omitFixedArtifact = mode === 'missing-candidate-artifact';
  const differentBaseFailure = mode === 'different-base-failure';
  let exercise: string;
  let teardown: string | undefined;
  if (process.platform !== 'win32') {
    const logQ = `'${value.spawnLog.replaceAll("'", "'\\''")}'`;
    exercise = [
      'state="$(tr -d \'\\r\\n \' < "$SVEGA_REPO_ROOT/src/app.txt")"',
      `printf '{"state":"%s"}\\n' "$state" >> ${logQ}`,
      differentBaseFailure
        ? 'obs="$state"; [ "$state" = broken ] && obs=different'
        : 'obs="$state"',
      'printf \'{"state":"%s","extra":true}\' "$obs" > "$SVEGA_OBSERVED_JSON"',
      omitFixedArtifact
        ? '[ "$state" = fixed ] || printf \'screen: %s\' "$state" > "$SVEGA_EVIDENCE_DIR/screen.txt"'
        : 'printf \'screen: %s\' "$state" > "$SVEGA_EVIDENCE_DIR/screen.txt"',
      '[ "$state" = fixed ]',
    ].join('; ');
    if (mode === 'baseline-teardown-failure') {
      teardown = 'state="$(tr -d \'\\r\\n \' < "$SVEGA_REPO_ROOT/src/app.txt")"; [ "$state" = broken ] && exit 7 || exit 0';
    }
  } else {
    const script = join(value.parent, `same-pr-bug-${mode}.mjs`);
    await writeFile(script, [
      "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      'const [log, action] = process.argv.slice(2);',
      "const state = readFileSync(join(process.env.SVEGA_REPO_ROOT, 'src', 'app.txt'), 'utf8').trim();",
      "if (action === 'teardown') process.exit(state === 'broken' ? 7 : 0);",
      "appendFileSync(log, JSON.stringify({ state }) + '\\n');",
      `const observedState = state === 'broken' && ${differentBaseFailure ? 'true' : 'false'} ? 'different' : state;`,
      "writeFileSync(process.env.SVEGA_OBSERVED_JSON, JSON.stringify({ state: observedState, extra: true }));",
      `if (!(state === 'fixed' && ${omitFixedArtifact ? 'true' : 'false'})) writeFileSync(join(process.env.SVEGA_EVIDENCE_DIR, 'screen.txt'), 'screen: ' + state);`,
      "process.exit(state === 'fixed' ? 0 : 1);",
    ].join('\n'));
    exercise = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(value.spawnLog)}`;
    if (mode === 'baseline-teardown-failure') {
      teardown = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(value.spawnLog)} teardown`;
    }
  }
  const driver: Driver = {
    ...value.driver, exercise,
    ...(teardown === undefined ? {} : { teardown }),
    envTemplate: { SVEGA_EXPECTED_JSON: '{"extra":true,"state":"fixed"}', SVEGA_BEFORE_JSON: '{"extra":true,"state":"broken"}' },
  };
  const options = { ...value.options, drivers: [driver] };
  const record = await signedRecord(value.root, options.baseSha, options.headSha);
  const input = request(options, record, [workItem(value.root, record), bugItem(value.root, record.baseSha)]);
  return { value, options, record, input };
}

export async function buildTrunkDriver(value: Awaited<ReturnType<typeof fixture>>): Promise<Driver> {
  if (process.platform !== 'win32') {
    const logQ = `'${value.spawnLog.replaceAll("'", "'\\''")}'`;
    return {
      ...value.driver,
      exercise: [
        'state="$(tr -d \'\\r\\n \' < "$SVEGA_REPO_ROOT/src/app.txt")"',
        'trunk="$(tr -d \'\\r\\n \' < "$SVEGA_REPO_ROOT/src/trunk.txt")"',
        `printf '{"state":"%s","trunk":"%s"}\\n' "$state" "$trunk" >> ${logQ}`,
        'printf \'screen: %s %s\' "$state" "$trunk" > "$SVEGA_EVIDENCE_DIR/screen.txt"',
        'printf \'{"state":"%s","extra":true}\' "$state" > "$SVEGA_OBSERVED_JSON"',
        '[ "$state" = fixed ] && [ "$trunk" = trunk-only ]',
      ].join('; '),
    };
  }
  const script = join(value.parent, 'driver-with-trunk.mjs');
  await writeFile(script, [
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    'const [log] = process.argv.slice(2);',
    "const state = readFileSync(join(process.env.SVEGA_REPO_ROOT, 'src', 'app.txt'), 'utf8').trim();",
    "const trunk = readFileSync(join(process.env.SVEGA_REPO_ROOT, 'src', 'trunk.txt'), 'utf8').trim();",
    "appendFileSync(log, JSON.stringify({ state, trunk }) + '\\n');",
    "writeFileSync(join(process.env.SVEGA_EVIDENCE_DIR, 'screen.txt'), 'screen: ' + state + ' ' + trunk);",
    "writeFileSync(process.env.SVEGA_OBSERVED_JSON, JSON.stringify({ state, extra: true }));",
    "process.exit(state === 'fixed' && trunk === 'trunk-only' ? 0 : 1);",
  ].join('\n'));
  return { ...value.driver, exercise: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(value.spawnLog)}` };
}
