import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { matchesPolicyPattern } from './policy-pack.js';

export interface ReviewProof {
  readonly commitSha: string;
  readonly command: string;
  readonly exitCode: number;
  readonly stdoutDigest: string;
  readonly stderrDigest: string;
  readonly verifierId: string;
  readonly ownerId: string;
  readonly receiptDigest: string;
  readonly signature?: string;
}

export interface ReviewProofInput {
  readonly commitSha: string;
  readonly command: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly verifierId: string;
  readonly ownerId: string;
  readonly signingKey?: string;
}

export interface ReviewProofExpectation {
  readonly commitSha: string;
  readonly ownerId: string;
  readonly command: string;
  readonly requirePass?: boolean;
  readonly signingKey?: string;
  readonly requireSignature?: boolean;
}

export type ReviewProofFailure =
  | 'malformed'
  | 'tampered'
  | 'signature-missing'
  | 'signature-invalid'
  | 'commit-mismatch'
  | 'command-mismatch'
  | 'owner-mismatch'
  | 'self-review'
  | 'command-failed';

export type ReviewProofVerification =
  | { readonly valid: true; readonly proof: ReviewProof }
  | { readonly valid: false; readonly failure: ReviewProofFailure; readonly reason: string };

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function computeReceiptDigest(proof: Omit<ReviewProof, 'receiptDigest' | 'signature'>): string {
  return sha256(JSON.stringify([
    'svega-review-proof-v1',
    proof.commitSha,
    proof.command,
    proof.exitCode,
    proof.stdoutDigest,
    proof.stderrDigest,
    proof.verifierId,
    proof.ownerId,
  ]));
}

function signReceipt(receiptDigest: string, signingKey: string): string {
  return createHmac('sha256', signingKey).update(receiptDigest).digest('hex');
}

function signatureMatches(signature: string, receiptDigest: string, signingKey: string): boolean {
  const actual = Buffer.from(signature);
  const wanted = Buffer.from(signReceipt(receiptDigest, signingKey));
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

export function createReviewProof(input: ReviewProofInput): ReviewProof {
  const body = {
    commitSha: input.commitSha,
    command: input.command,
    exitCode: input.exitCode,
    stdoutDigest: sha256(input.stdout),
    stderrDigest: sha256(input.stderr),
    verifierId: input.verifierId,
    ownerId: input.ownerId,
  };
  const receiptDigest = computeReceiptDigest(body);
  if (input.signingKey === undefined) return { ...body, receiptDigest };
  if (!isText(input.signingKey)) throw new Error('signingKey must not be blank.');
  return { ...body, receiptDigest, signature: signReceipt(receiptDigest, input.signingKey) };
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseReviewProof(value: unknown): ReviewProof | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  if (!('commitSha' in value && 'command' in value && 'exitCode' in value && 'stdoutDigest' in value
    && 'stderrDigest' in value && 'verifierId' in value && 'ownerId' in value && 'receiptDigest' in value)) {
    return undefined;
  }
  const { commitSha, command, exitCode, stdoutDigest, stderrDigest, verifierId, ownerId, receiptDigest } = value;
  if (!(isText(commitSha) && isText(command) && isText(stdoutDigest) && isText(stderrDigest)
    && isText(verifierId) && isText(ownerId) && isText(receiptDigest))) {
    return undefined;
  }
  if (typeof exitCode !== 'number' || !Number.isInteger(exitCode)) return undefined;
  const proof = { commitSha, command, exitCode, stdoutDigest, stderrDigest, verifierId, ownerId, receiptDigest };
  if (!('signature' in value) || value.signature === undefined) return proof;
  return isText(value.signature) ? { ...proof, signature: value.signature } : undefined;
}

function normalizeIdentity(id: string): string {
  return id.trim().toLowerCase();
}

function reject(failure: ReviewProofFailure, reason: string): ReviewProofVerification {
  return { valid: false, failure, reason };
}

function checkSignature(proof: ReviewProof, expected: ReviewProofExpectation): ReviewProofVerification | undefined {
  const { signingKey, requireSignature } = expected;
  if (signingKey === undefined && !requireSignature) return undefined;
  if (proof.signature === undefined) return reject('signature-missing', 'Review proof is not signed.');
  if (!isText(signingKey) || !signatureMatches(proof.signature, proof.receiptDigest, signingKey)) {
    return reject('signature-invalid', 'Review proof signature cannot be verified with the signing key.');
  }
  return undefined;
}

export function verifyReviewProof(candidate: unknown, expected: ReviewProofExpectation): ReviewProofVerification {
  const proof = parseReviewProof(candidate);
  if (proof === undefined) return reject('malformed', 'Review proof is missing or has invalid fields.');
  if (proof.receiptDigest !== computeReceiptDigest(proof)) {
    return reject('tampered', 'Receipt digest does not match the proof contents.');
  }
  const signatureRejection = checkSignature(proof, expected);
  if (signatureRejection !== undefined) return signatureRejection;
  if (proof.commitSha !== expected.commitSha) {
    return reject('commit-mismatch', `Proof covers commit ${proof.commitSha}, expected ${expected.commitSha}.`);
  }
  if (proof.command !== expected.command) {
    return reject('command-mismatch', `Proof ran "${proof.command}", expected "${expected.command}".`);
  }
  if (normalizeIdentity(proof.ownerId) !== normalizeIdentity(expected.ownerId)) {
    return reject('owner-mismatch', `Proof names owner ${proof.ownerId}, expected ${expected.ownerId}.`);
  }
  if (normalizeIdentity(proof.verifierId) === normalizeIdentity(proof.ownerId)) {
    return reject('self-review', 'Review proof requires a verifier other than the owner.');
  }
  if ((expected.requirePass ?? true) && proof.exitCode !== 0) {
    return reject('command-failed', `Verification command exited with code ${proof.exitCode}.`);
  }
  return { valid: true, proof };
}

export type DiffFileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface DiffFile {
  readonly path: string;
  readonly status: DiffFileStatus;
}

export interface DiffTestDeltaInput {
  readonly changedFiles: readonly DiffFile[];
  readonly testPatterns?: readonly string[];
  readonly excludePatterns?: readonly string[];
}

export interface DiffTestDeltaResult {
  readonly passed: boolean;
  readonly productionFiles: readonly string[];
  readonly testFiles: readonly string[];
  readonly reason: string;
}

export const DEFAULT_TEST_PATTERNS: readonly string[] = [
  '**/*.test.*',
  '**/*.spec.*',
  '**/*_test.*',
  '**/test_*.py',
  '**/__tests__/**',
  '**/test/**',
  '**/tests/**',
];

const CODE_FILE_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx|py|go|rs|rb|java|kts?|scala|swift|dart|cs|php|exs?|c|cc|cpp|mm?|sh|bats)$/i;

export const DEFAULT_NON_PRODUCTION_PATTERNS: readonly string[] = [
  '**/*.md',
  '**/*.mdx',
  '**/*.txt',
  '**/*.json',
  '**/*.yaml',
  '**/*.yml',
  '**/*.toml',
  'docs/**',
  '.github/**',
  '**/LICENSE',
  '**/.gitignore',
  '**/.editorconfig',
];

function matchesAny(patterns: readonly string[], path: string): boolean {
  return patterns.some((pattern) => matchesPolicyPattern(pattern, path));
}

export function checkDiffTestDelta(input: DiffTestDeltaInput): DiffTestDeltaResult {
  const testPatterns = input.testPatterns ?? DEFAULT_TEST_PATTERNS;
  const excludePatterns = input.excludePatterns ?? DEFAULT_NON_PRODUCTION_PATTERNS;
  const productionFiles: string[] = [];
  const testFiles: string[] = [];
  for (const { path, status } of input.changedFiles) {
    if (matchesAny(testPatterns, path)) {
      if (CODE_FILE_EXTENSION.test(path) && (status === 'added' || status === 'modified')) testFiles.push(path);
    } else if (!matchesAny(excludePatterns, path)) {
      productionFiles.push(path);
    }
  }
  if (productionFiles.length === 0) {
    return { passed: true, productionFiles, testFiles, reason: 'No production source changes.' };
  }
  if (testFiles.length === 0) {
    return {
      passed: false,
      productionFiles,
      testFiles,
      reason: `${productionFiles.length} production file(s) changed without an added or modified test.`,
    };
  }
  return { passed: true, productionFiles, testFiles, reason: 'Production changes include added or modified tests.' };
}

export interface GithubRulesetInput {
  readonly name: string;
  readonly branches: readonly string[];
  readonly requiredStatusChecks: readonly string[];
  readonly requiredApprovals?: number;
  readonly requireLinearHistory?: boolean;
  readonly blockForcePushes?: boolean;
  readonly enforcement?: 'active' | 'evaluate' | 'disabled';
}

export type GithubRule =
  | { readonly type: 'deletion' | 'non_fast_forward' | 'required_linear_history' }
  | {
    readonly type: 'pull_request';
    readonly parameters: {
      readonly required_approving_review_count: number;
      readonly dismiss_stale_reviews_on_push: boolean;
      readonly require_code_owner_review: boolean;
      readonly require_last_push_approval: boolean;
      readonly required_review_thread_resolution: boolean;
    };
  }
  | {
    readonly type: 'required_status_checks';
    readonly parameters: {
      readonly strict_required_status_checks_policy: boolean;
      readonly required_status_checks: readonly { readonly context: string }[];
    };
  };

export interface GithubRulesetConfig {
  readonly name: string;
  readonly target: 'branch';
  readonly enforcement: 'active' | 'evaluate' | 'disabled';
  readonly bypass_actors: readonly never[];
  readonly conditions: {
    readonly ref_name: { readonly include: readonly string[]; readonly exclude: readonly string[] };
  };
  readonly rules: readonly GithubRule[];
}

function sortedUnique(values: readonly string[]): readonly string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort();
}

const RULESET_SELECTORS: ReadonlySet<string> = new Set(['~ALL', '~DEFAULT_BRANCH']);

function toRefPattern(branch: string): string {
  return RULESET_SELECTORS.has(branch) || branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
}

export function exportGithubRulesetConfig(input: GithubRulesetInput): GithubRulesetConfig {
  const include = sortedUnique(sortedUnique(input.branches).map(toRefPattern));
  if (include.length === 0) throw new Error('A GitHub ruleset requires at least one protected branch pattern.');
  const requiredApprovals = input.requiredApprovals ?? 1;
  if (!Number.isInteger(requiredApprovals) || requiredApprovals < 0 || requiredApprovals > 10) {
    throw new Error('requiredApprovals must be an integer from 0 to 10.');
  }
  const checks = sortedUnique(input.requiredStatusChecks);

  const rules: GithubRule[] = [{ type: 'deletion' }];
  if (input.blockForcePushes ?? true) rules.push({ type: 'non_fast_forward' });
  if (input.requireLinearHistory ?? true) rules.push({ type: 'required_linear_history' });
  rules.push({
    type: 'pull_request',
    parameters: {
      required_approving_review_count: requiredApprovals,
      dismiss_stale_reviews_on_push: true,
      require_code_owner_review: false,
      require_last_push_approval: requiredApprovals > 0,
      required_review_thread_resolution: false,
    },
  });
  if (checks.length > 0) {
    rules.push({
      type: 'required_status_checks',
      parameters: {
        strict_required_status_checks_policy: true,
        required_status_checks: checks.map((context) => ({ context })),
      },
    });
  }

  return {
    name: input.name,
    target: 'branch',
    enforcement: input.enforcement ?? 'active',
    bypass_actors: [],
    conditions: { ref_name: { include, exclude: [] } },
    rules,
  };
}
