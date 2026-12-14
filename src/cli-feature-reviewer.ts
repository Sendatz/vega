import { parseNameList } from './cli-feature-settings.js';

export interface VerifierCredentials {
  readonly signingKey: string;
  readonly roster: readonly string[];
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
