import { execGit } from './core/git.js';
import { evaluateTrunkImpact, type EvaluatedTrunkImpact } from './core/landing.js';
import { computeDeltaFingerprint, computeGitPatchId, resolveCommit } from './core/verdict-ledger.js';
import type { GateLooseningFinding, VerdictAuthPolicy, VerdictRecord } from './types.js';
import { assertReviewedVerifier, type VerifierCredentials } from './cli-feature-reviewer.js';

export interface ReviewedFeaturePatch {
  readonly baseSha: string;
  readonly headSha: string;
  readonly patchId: string;
  readonly deltaFingerprint: string;
  readonly policyHash: string;
  readonly gateLoosening: readonly GateLooseningFinding[];
  readonly authPolicy: VerdictAuthPolicy;
}

export async function assertReviewedFeaturePatch(input: {
  readonly repoRoot: string;
  readonly headSha: string;
  readonly trunkSha: string;
  readonly record: VerdictRecord;
  readonly rebasedCount: number;
}, patch: ReviewedFeaturePatch, credentials: VerifierCredentials): Promise<void> {
  if (!Number.isSafeInteger(input.rebasedCount) || input.rebasedCount < 0) {
    throw new Error('Feature patch review requires a non-negative rebase count.');
  }
  if (credentials.signingKey.trim().length === 0) throw new Error('Feature patch review requires a verifier signing key.');
  for (const [label, sha] of [
    ['patch base', patch.baseSha], ['patch head', patch.headSha], ['input head', input.headSha], ['trunk', input.trunkSha],
    ['record base', input.record.baseSha], ['record head', input.record.headSha],
  ] as const) {
    if (!isFullObjectId(sha)) throw new Error(`Feature patch review has an invalid ${label} commit ID.`);
  }
  if (input.record.headSha !== input.headSha || patch.headSha !== input.headSha) {
    throw new Error('Feature patch review head does not match the signed review.');
  }
  if (input.record.baseSha !== patch.baseSha) throw new Error('Feature patch review base does not match the signed review.');
  if (patch.patchId.trim().length === 0 || patch.patchId !== input.record.patchId) {
    throw new Error('Feature patch ID does not match the signed review.');
  }
  if (patch.policyHash.trim().length === 0 || patch.policyHash !== input.record.policyHash) {
    throw new Error('Feature patch policy hash does not match the signed review.');
  }
  if (patch.deltaFingerprint.trim().length === 0 || patch.deltaFingerprint !== input.record.deltaFingerprint) {
    throw new Error('Feature patch delta fingerprint does not match the signed review.');
  }
  assertReviewedVerifier(credentials, input.record);

  const resolved = await Promise.all([
    resolveFullCommit(input.repoRoot, patch.baseSha, 'patch base'),
    resolveFullCommit(input.repoRoot, input.headSha, 'head'),
    resolveFullCommit(input.repoRoot, input.trunkSha, 'trunk'),
  ]);
  const [baseSha, headSha, trunkSha] = resolved;
  let mergeBasesOutput: string;
  try {
    mergeBasesOutput = await execGit(input.repoRoot, ['merge-base', '--all', trunkSha, headSha]);
  } catch {
    throw new Error('Feature patch review cannot determine the Git merge base.');
  }
  const mergeBases = mergeBasesOutput.trim().split('\n');
  if (mergeBases.length !== 1 || mergeBases[0] === undefined || !isFullObjectId(mergeBases[0])) {
    throw new Error('Feature patch review requires one unambiguous Git merge base.');
  }
  if (baseSha !== mergeBases[0]) throw new Error('Feature patch base is not the actual merge base of trunk and head.');

  let currentPatchId: string;
  let currentDeltaFingerprint: string;
  try {
    [currentPatchId, currentDeltaFingerprint] = await Promise.all([
      computeGitPatchId(input.repoRoot, baseSha, headSha),
      computeDeltaFingerprint(input.repoRoot, baseSha, headSha),
    ]);
  } catch {
    throw new Error('Feature patch review cannot verify the current patch content.');
  }
  if (currentPatchId !== patch.patchId || currentDeltaFingerprint !== patch.deltaFingerprint) {
    throw new Error('Feature patch content does not match the signed review.');
  }
  const authPolicy: VerdictAuthPolicy = {
    ...patch.authPolicy,
    verifierSigningKey: credentials.signingKey,
    authorizedVerifiers: credentials.roster,
    requireSignedReceipts: true,
  };
  let impact: EvaluatedTrunkImpact;
  try {
    impact = await evaluateTrunkImpact({
      worktreeRoot: input.repoRoot,
      baseRef: baseSha,
      headRef: headSha,
      trunkRef: trunkSha,
      rebasedCount: input.rebasedCount,
      verdictRecord: input.record,
      currentHeadSha: headSha,
      currentPatchId,
      currentBaseSha: baseSha,
      currentDeltaFingerprint,
      currentPolicyHash: patch.policyHash,
      authPolicy,
      stackMode: false,
      gateLoosening: patch.gateLoosening,
    });
  } catch {
    throw new Error('Feature patch review could not evaluate trunk impact.');
  }
  if (impact.action !== 'merge') {
    throw new Error(`Feature patch review cannot proceed: ${impact.action}. ${impact.reasons.join(' ')}`);
  }
}

function isFullObjectId(value: string): boolean {
  return /^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

async function resolveFullCommit(repoRoot: string, sha: string, label: string): Promise<string> {
  try {
    const resolved = await resolveCommit(repoRoot, sha);
    if (resolved !== sha) throw new Error('not canonical');
    return resolved;
  } catch {
    throw new Error(`Feature patch review has an invalid ${label} commit.`);
  }
}
