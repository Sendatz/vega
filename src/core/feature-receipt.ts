import { createHash } from 'node:crypto';
import { createReviewProof, verifyReviewProof, type ReviewProof, type ReviewProofFailure } from './review-proof.js';

const SCHEMA = 'svega-feature-receipt-v1';
const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA256 = /^[0-9a-f]{64}$/;
const REVISION_FIELDS = ['headSha', 'baseSha', 'trunkSha', 'candidateTreeSha', 'policyDigest'] as const;

export interface FeatureRevision {
  readonly headSha: string;
  readonly baseSha: string;
  readonly trunkSha: string;
  readonly candidateTreeSha: string;
  readonly policyDigest: string;
}

export interface FeatureArtifact {
  readonly path: string;
  readonly sha256: string;
}

export interface FeatureIdentity {
  readonly featureId: string;
  readonly driverId: string;
  readonly scenario?: string;
}

export interface FeatureObservation extends FeatureIdentity {
  readonly expected: string;
  readonly observed: string;
  readonly command: string;
  readonly exitCode: number;
  readonly stdoutSha256: string;
  readonly stderrSha256: string;
  readonly artifacts: readonly FeatureArtifact[];
}

export interface FeatureReceiptInput extends FeatureRevision {
  readonly ownerId: string;
  readonly verifierId: string;
  readonly features: readonly FeatureObservation[];
  readonly signingKey?: string;
}

export interface FeatureReceiptExpectation extends FeatureRevision {
  readonly ownerId: string;
  readonly verifierId: string;
  readonly unattended: boolean;
  readonly signingKey?: string;
}

export interface FeatureEvidence extends FeatureIdentity {
  readonly expectedSha256: string;
  readonly observedSha256: string;
  readonly commandSha256: string;
  readonly exitCode: number;
  readonly stdoutSha256: string;
  readonly stderrSha256: string;
  readonly artifacts: readonly FeatureArtifact[];
}

export interface FeatureReceiptBody extends FeatureRevision {
  readonly schema: typeof SCHEMA;
  readonly ownerId: string;
  readonly verifierId: string;
  readonly features: readonly FeatureEvidence[];
}

export interface FeatureReceipt {
  readonly body: FeatureReceiptBody;
  readonly proof: ReviewProof;
}

export type FeatureReceiptFailure =
  | ReviewProofFailure
  | 'key-missing'
  | 'invalid-expectation'
  | 'reviewer-mismatch'
  | 'revision-mismatch';

interface Rejection {
  readonly valid: false;
  readonly failure: FeatureReceiptFailure;
  readonly reason: string;
}

export type FeatureReceiptVerification = { readonly valid: true; readonly proof: ReviewProof } | Rejection;

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, entry: unknown) => (isRecord(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map((key) => [key, entry[key]]))
    : entry));
}

function identityKey({ featureId, driverId, scenario }: FeatureIdentity): string {
  return JSON.stringify([featureId, driverId, scenario ?? null]);
}

function byText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function toEvidence(observation: FeatureObservation): FeatureEvidence {
  const { featureId, driverId, scenario, exitCode, stdoutSha256, stderrSha256 } = observation;
  return {
    featureId,
    driverId,
    ...(scenario === undefined ? {} : { scenario }),
    expectedSha256: sha256(observation.expected),
    observedSha256: sha256(observation.observed),
    commandSha256: sha256(observation.command),
    exitCode,
    stdoutSha256,
    stderrSha256,
    artifacts: observation.artifacts
      .map((artifact) => ({ path: artifact.path, sha256: artifact.sha256 }))
      .sort((a, b) => byText(a.path, b.path)),
  };
}

function buildBody(input: Omit<FeatureReceiptInput, 'signingKey'>): FeatureReceiptBody {
  const { headSha, baseSha, trunkSha, candidateTreeSha, policyDigest, ownerId, verifierId } = input;
  return {
    schema: SCHEMA,
    headSha,
    baseSha,
    trunkSha,
    candidateTreeSha,
    policyDigest,
    ownerId,
    verifierId,
    features: [...input.features].sort((a, b) => byText(identityKey(a), identityKey(b))).map(toEvidence),
  };
}

export function createFeatureReceipt(input: FeatureReceiptInput): FeatureReceipt {
  const body = buildBody(input);
  const proof = createReviewProof({
    commitSha: body.headSha,
    command: SCHEMA,
    exitCode: 0,
    stdout: canonicalJson(body) ?? '',
    stderr: '',
    verifierId: body.verifierId,
    ownerId: body.ownerId,
    ...(input.signingKey === undefined ? {} : { signingKey: input.signingKey }),
  });
  return { body, proof };
}

function reject(failure: FeatureReceiptFailure, reason: string): Rejection {
  return { valid: false, failure, reason };
}

function isText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function checkExpectation(expected: FeatureReceiptExpectation): Rejection | undefined {
  if (!REVISION_FIELDS.every((field) => (field === 'policyDigest' ? SHA256 : GIT_OBJECT_ID).test(expected[field]))
    || !isText(expected.ownerId) || !isText(expected.verifierId)) {
    return reject('invalid-expectation', 'Expected revision or identities are incomplete.');
  }
  return undefined;
}

function parseCandidate(candidate: unknown): { body: Readonly<Record<string, unknown>>; proof: unknown; canonical: string } | undefined {
  if (!isRecord(candidate) || !isRecord(candidate['body'])) return undefined;
  try {
    const canonical = canonicalJson(candidate['body']);
    return canonical === undefined ? undefined : { body: candidate['body'], proof: candidate['proof'], canonical };
  } catch {
    return undefined;
  }
}

export function verifyFeatureReceipt(candidate: unknown, expected: FeatureReceiptExpectation): FeatureReceiptVerification {
  const unattended = expected.unattended !== false;
  const signingKey = isText(expected.signingKey) ? expected.signingKey : undefined;
  if (signingKey === undefined && (unattended || expected.signingKey !== undefined)) {
    return reject('key-missing', 'Signed evidence is required and no signing key was supplied.');
  }
  const expectationRejection = checkExpectation(expected);
  if (expectationRejection !== undefined) return expectationRejection;
  const parsed = parseCandidate(candidate);
  if (parsed === undefined) return reject('malformed', 'Feature receipt is missing or has invalid fields.');
  const verification = verifyReviewProof(parsed.proof, {
    commitSha: expected.headSha,
    ownerId: expected.ownerId,
    command: SCHEMA,
    requireSignature: unattended,
    ...(signingKey === undefined ? {} : { signingKey }),
  });
  if (!verification.valid) return reject(verification.failure, `Review proof rejected: ${verification.failure}.`);
  const { proof } = verification;
  if (proof.stdoutDigest !== sha256(parsed.canonical)) {
    return reject('tampered', 'Receipt body does not match its review proof.');
  }
  if (proof.verifierId !== expected.verifierId || parsed.body['verifierId'] !== expected.verifierId) {
    return reject('reviewer-mismatch', 'Receipt was not produced by the assigned reviewer.');
  }
  if (proof.ownerId !== expected.ownerId || parsed.body['ownerId'] !== expected.ownerId) {
    return reject('owner-mismatch', 'Receipt does not name the expected owner.');
  }
  const drifted = REVISION_FIELDS.find((field) => parsed.body[field] !== expected[field]);
  if (drifted !== undefined) return reject('revision-mismatch', `Receipt ${drifted} differs from the reviewed revision.`);
  return { valid: true, proof };
}
