import type { RejectedChange } from '../types.js';

const gitHashPattern = /^[0-9a-f]+$/;
const nonzeroHashPattern = /[1-9a-f]/;
const deltaFingerprintPattern = /^v2:[0-9a-f]{64}$/;

type OwnDataValue =
  | { readonly present: false }
  | { readonly present: true; readonly value: unknown };

function ownDataValue(value: object, key: string): OwnDataValue {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined || !('value' in descriptor)) return { present: false };
  return { present: true, value: descriptor.value as unknown };
}

function ownString(value: object, key: string): string | undefined {
  const field = ownDataValue(value, key);
  return field.present && typeof field.value === 'string' ? field.value : undefined;
}

function isGitHashPair(headSha: unknown, treeSha: unknown): boolean {
  if (typeof headSha !== 'string' || typeof treeSha !== 'string') return false;
  if (headSha.length !== 40 && headSha.length !== 64) return false;
  return treeSha.length === headSha.length
    && gitHashPattern.test(headSha)
    && gitHashPattern.test(treeSha)
    && nonzeroHashPattern.test(headSha)
    && nonzeroHashPattern.test(treeSha);
}

function isNonemptyDeltaFingerprint(value: unknown): value is string {
  return typeof value === 'string' && deltaFingerprintPattern.test(value);
}

function isDeltaFingerprint(value: unknown): boolean {
  return value === 'empty' || isNonemptyDeltaFingerprint(value);
}

export function isRejectedChange(value: unknown): value is RejectedChange {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== 3) return false;
  for (const key of keys) {
    if (key !== 'headSha' && key !== 'treeSha' && key !== 'deltaFingerprint') return false;
  }
  const headSha = ownDataValue(value, 'headSha');
  const treeSha = ownDataValue(value, 'treeSha');
  const deltaFingerprint = ownDataValue(value, 'deltaFingerprint');
  if (!headSha.present || !treeSha.present || !deltaFingerprint.present) return false;
  return isGitHashPair(headSha.value, treeSha.value) && isDeltaFingerprint(deltaFingerprint.value);
}

export function matchesRejectedChange(
  candidate: RejectedChange,
  prior: { readonly headSha: string; readonly treeSha?: string; readonly deltaFingerprint?: string },
): boolean {
  if (!isRejectedChange(candidate)) throw new TypeError('Invalid rejected change');
  if (typeof prior !== 'object' || prior === null || Array.isArray(prior)) return false;
  if (ownString(prior, 'headSha') === candidate.headSha) return true;
  if (ownString(prior, 'treeSha') === candidate.treeSha) return true;
  const deltaFingerprint = ownString(prior, 'deltaFingerprint');
  return isNonemptyDeltaFingerprint(deltaFingerprint) && deltaFingerprint === candidate.deltaFingerprint;
}
