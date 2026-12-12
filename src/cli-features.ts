import type { VerifiedCandidateOptions } from './runners/verified-candidate.js';

export type ReviewedCandidate = Omit<VerifiedCandidateOptions, 'signingKey' | 'policyDigest'> & {
  readonly prRef: string;
  readonly policyHash: string;
};

export interface VerifierCredentials {
  readonly signingKey: string;
  readonly roster: readonly string[];
}

export function parseNameList(raw: string | undefined, name: string): readonly string[] {
  if (raw === undefined) throw new Error(`${name} is required.`);
  const names = raw.split(',').map((entry) => entry.trim());
  if (names.includes('')) throw new Error(`${name} must not contain a blank entry.`);
  if (new Set(names).size !== names.length) throw new Error(`${name} must not contain a duplicate entry.`);
  return names;
}

export function verifierCredentials(env: NodeJS.ProcessEnv): VerifierCredentials {
  const signingKey = env.SVEGA_VERIFIER_SIGNING_KEY;
  if (signingKey === undefined || signingKey.trim() === '') throw new Error('SVEGA_VERIFIER_SIGNING_KEY is required.');
  return { signingKey, roster: parseNameList(env.SVEGA_AUTHORIZED_VERIFIERS, 'SVEGA_AUTHORIZED_VERIFIERS') };
}

export function assertReviewedVerifier(
  { roster }: VerifierCredentials, record: { readonly ownerId: string; readonly verifierId: string }, caller?: string,
): void {
  const verifier = caller ?? record.verifierId.trim();
  if (!roster.includes(verifier)) throw new Error(`${verifier} is not an authorized verifier.`);
  if (verifier.toLowerCase() === record.ownerId.trim().toLowerCase()) {
    throw new Error(`The verifier must be independent of the owner ${record.ownerId}.`);
  }
  if (verifier !== record.verifierId.trim()) {
    throw new Error(`${verifier} is not the recorded verifier ${record.verifierId}.`);
  }
}
