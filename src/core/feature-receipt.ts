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

export interface FeatureArtifactBytes {
  readonly path: string;
  readonly bytes: Uint8Array;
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

export interface FeatureFailureObservation extends FeatureObservation {
  readonly failureReason: string;
}

export interface FeatureResult extends FeatureObservation {
  readonly before?: FeatureFailureObservation;
}

type WithArtifactBytes<T extends FeatureObservation> = Omit<T, 'artifacts'> & {
  readonly artifacts: readonly FeatureArtifactBytes[];
};

export type FeatureRecord = WithArtifactBytes<FeatureObservation> & {
  readonly before?: WithArtifactBytes<FeatureFailureObservation>;
};

type Hashed<T extends FeatureObservation> = Omit<T, 'artifacts' | 'before'> & {
  readonly artifacts: readonly FeatureArtifact[];
  readonly before?: FeatureFailureObservation;
};

export interface FeatureRequirement extends FeatureIdentity {
  readonly expected: string;
  readonly command: string;
  readonly bug?: { readonly failureReason: string };
}

export interface FeatureReceiptInput extends FeatureRevision {
  readonly ownerId: string;
  readonly verifierId: string;
  readonly features: readonly FeatureResult[];
  readonly signingKey?: string;
}

export interface FeatureReceiptExpectation extends FeatureRevision {
  readonly ownerId: string;
  readonly verifierId: string;
  readonly required: readonly FeatureRequirement[];
  readonly records: readonly FeatureRecord[];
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
  readonly features: readonly (FeatureEvidence & {
    readonly before?: FeatureEvidence & { readonly failureReasonSha256: string };
  })[];
}

export interface FeatureReceipt {
  readonly body: FeatureReceiptBody;
  readonly proof: ReviewProof;
}

export type FeatureReceiptFailure =
  | ReviewProofFailure
  | 'key-missing'
  | 'invalid-expectation'
  | 'duplicate-feature'
  | 'missing-feature'
  | 'unexpected-feature'
  | 'expectation-mismatch'
  | 'unknown-outcome'
  | 'feature-failed'
  | 'failure-not-reproduced'
  | 'reviewer-mismatch'
  | 'revision-mismatch'
  | 'feature-mismatch'
  | 'artifact-mismatch'
  | 'observation-mismatch';

interface Rejection {
  readonly valid: false;
  readonly failure: FeatureReceiptFailure;
  readonly reason: string;
}

export type FeatureReceiptVerification = { readonly valid: true; readonly receipt: FeatureReceipt } | Rejection;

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
    features: [...input.features]
      .sort((a, b) => byText(identityKey(a), identityKey(b)))
      .map((feature) => (feature.before === undefined ? toEvidence(feature) : {
        ...toEvidence(feature),
        before: { ...toEvidence(feature.before), failureReasonSha256: sha256(feature.before.failureReason) },
      })),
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

function hashArtifacts<T extends FeatureObservation>(observation: WithArtifactBytes<T>) {
  return {
    ...observation,
    artifacts: observation.artifacts.map(({ path, bytes }) => ({ path, sha256: sha256(bytes) })),
  };
}

export function hashFeatureArtifacts(record: FeatureRecord): FeatureResult;
export function hashFeatureArtifacts<T extends FeatureObservation>(observation: WithArtifactBytes<T> & FeatureRecord): Hashed<T>;
export function hashFeatureArtifacts({ before, ...after }: FeatureRecord): FeatureResult {
  const result = hashArtifacts<FeatureObservation>(after);
  return before === undefined
    ? result
    : { ...result, before: hashArtifacts<FeatureFailureObservation>(before) };
}

function reject(failure: FeatureReceiptFailure, reason: string): Rejection {
  return { valid: false, failure, reason };
}

function isText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function isRelativePath(path: string): boolean {
  return isText(path) && !/^(?:[/\\]|[A-Za-z]:)/.test(path)
    && path.split(/[/\\]/).every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function hasDuplicates(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

function isKnownOutcome(observation: WithArtifactBytes<FeatureObservation>): boolean {
  return Number.isInteger(observation.exitCode)
    && observation.exitCode >= 0
    && observation.exitCode <= 255
    && isText(observation.observed)
    && SHA256.test(observation.stdoutSha256)
    && SHA256.test(observation.stderrSha256)
    && observation.artifacts.every(({ path, bytes }) => isRelativePath(path) && bytes instanceof Uint8Array)
    && !hasDuplicates(observation.artifacts.map(({ path }) => path));
}

function matchesRequirement(observation: FeatureIdentity & { expected: string; command: string }, requirement: FeatureRequirement) {
  return identityKey(observation) === identityKey(requirement)
    && observation.expected === requirement.expected
    && observation.command === requirement.command;
}

function checkBefore(requirement: FeatureRequirement, before: FeatureRecord['before']): Rejection | undefined {
  const feature = `Feature ${requirement.featureId}`;
  if (requirement.bug === undefined) {
    return before === undefined
      ? undefined
      : reject('expectation-mismatch', `${feature} carries a before-run that policy does not call for.`);
  }
  if (before === undefined) return reject('failure-not-reproduced', `${feature} has no failing before-run.`);
  if (!matchesRequirement(before, requirement) || before.failureReason !== requirement.bug.failureReason) {
    return reject('expectation-mismatch', `${feature} before-run differs from the policy scenario or failure reason.`);
  }
  if (!isKnownOutcome(before)) return reject('unknown-outcome', `${feature} before-run has no usable outcome.`);
  if (before.exitCode === 0 || before.observed === before.expected) {
    return reject('failure-not-reproduced', `${feature} before-run did not fail.`);
  }
  return undefined;
}

function checkRecord(requirement: FeatureRequirement, record: FeatureRecord): Rejection | undefined {
  const feature = `Feature ${requirement.featureId}`;
  if (!matchesRequirement(record, requirement)) {
    return reject('expectation-mismatch', `${feature} ran a different command or expectation than policy fixes.`);
  }
  if (!isKnownOutcome(record)) return reject('unknown-outcome', `${feature} has no usable outcome.`);
  if (record.exitCode !== 0 || record.observed !== record.expected) {
    return reject('feature-failed', `${feature} did not produce the expected result.`);
  }
  return checkBefore(requirement, record.before);
}

function isUsableRequirement(requirement: FeatureRequirement): boolean {
  const { featureId, driverId, scenario, expected, command, bug } = requirement;
  return [featureId, driverId, expected, command].every(isText)
    && (scenario === undefined || isText(scenario))
    && (bug === undefined || (isText(scenario) && isText(bug.failureReason)));
}

function checkExpectation(expected: FeatureReceiptExpectation): Rejection | undefined {
  const { required, records } = expected;
  if (!REVISION_FIELDS.every((field) => (field === 'policyDigest' ? SHA256 : GIT_OBJECT_ID).test(expected[field]))
    || !isText(expected.ownerId) || !isText(expected.verifierId)
    || required.length === 0 || !required.every(isUsableRequirement)) {
    return reject('invalid-expectation', 'Expected revision, identities, or required features are incomplete.');
  }
  const requiredKeys = required.map(identityKey);
  const recordsByKey = new Map(records.map((record) => [identityKey(record), record]));
  if (hasDuplicates(requiredKeys) || recordsByKey.size !== records.length) {
    return reject('duplicate-feature', 'A feature is listed more than once.');
  }
  for (const requirement of required) {
    const record = recordsByKey.get(identityKey(requirement));
    if (record === undefined) return reject('missing-feature', `Feature ${requirement.featureId} has no observation.`);
    const rejection = checkRecord(requirement, record);
    if (rejection !== undefined) return rejection;
  }
  if (records.length !== required.length) {
    return reject('unexpected-feature', 'An observation does not belong to any required feature.');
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

function describeDifference(actual: unknown, wanted: FeatureReceiptBody['features']): Rejection {
  const features: readonly unknown[] = Array.isArray(actual) ? actual : [];
  const identities = (list: readonly unknown[]): string | undefined => canonicalJson(list.map((entry) => (isRecord(entry)
    ? [entry['featureId'], entry['driverId'], entry['scenario']]
    : entry)));
  if (identities(features) !== identities(wanted)) {
    return reject('feature-mismatch', 'Receipt features differ from the required features.');
  }
  const artifacts = (list: readonly unknown[]): string | undefined => canonicalJson(list.map((entry) => (isRecord(entry)
    ? [entry['artifacts'], isRecord(entry['before']) ? entry['before']['artifacts'] : undefined]
    : entry)));
  return artifacts(features) === artifacts(wanted)
    ? reject('observation-mismatch', 'Receipt observations differ from the independent records.')
    : reject('artifact-mismatch', 'Receipt artifact hashes differ from the independent artifact bytes.');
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

  const body = buildBody({ ...expected, features: expected.records.map((record) => hashFeatureArtifacts(record)) });
  if (parsed.canonical !== canonicalJson(body)) return describeDifference(parsed.body['features'], body.features);
  return { valid: true, receipt: { body, proof } };
}
