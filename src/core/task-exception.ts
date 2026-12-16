import type { ExceptionReceipt, ExceptionTarget, VerdictAuthPolicy } from '../types.js';
import { signReceiptDigest, verifyReceiptSignature } from './receipt-signature.js';
import { exceptionTargetId, isExceptionTarget } from './task-exception-target.js';
import { computeConfigHash } from './trust.js';

type Approval = Pick<ExceptionReceipt, 'signedBy' | 'reason' | 'proof' | 'expiresAt'>;
type Statement = Omit<ExceptionReceipt, 'digest' | 'signature'>;

const APPROVAL_KEYS: readonly (keyof Approval)[] = ['signedBy', 'reason', 'proof', 'expiresAt'];
const RECEIPT_KEYS: readonly (keyof ExceptionReceipt)[] = [
  'target', ...APPROVAL_KEYS, 'signedAt', 'digest', 'signature',
];
const UTC_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{3})?Z$/u;
const HEX_256 = /^[0-9a-f]{64}$/u;
const CONTROL_CHARACTER = /\p{Cc}/u;

function hasExactKeys<K extends string>(value: unknown, expected: readonly K[]): value is Record<K, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null)
    && Reflect.ownKeys(value).length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !CONTROL_CHARACTER.test(value);
}

function foldCase(value: string): string {
  return value.toUpperCase().toLowerCase();
}

function parseTime(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = UTC_TIME.exec(value);
  if (match === null) return undefined;
  const time = Date.parse(value);
  const canonical = `${match[1]}${match[2] ?? '.000'}Z`;
  return Number.isFinite(time) && new Date(time).toISOString() === canonical ? time : undefined;
}

function statementError(
  { target, signedBy, reason, proof, signedAt, expiresAt }: Record<keyof Statement, unknown>,
): string | undefined {
  if (!isExceptionTarget(target)) return 'Exception target is incomplete or invalid.';
  if (!isText(signedBy) || signedBy !== signedBy.trim() || foldCase(signedBy) === foldCase(target.ownerId)) {
    return 'signedBy must be a trimmed identity other than the task owner.';
  }
  if (!isText(reason)) return 'reason must be nonblank text without control characters.';
  if (!isText(proof)) return 'proof must be nonblank text without control characters.';
  const signed = parseTime(signedAt);
  const expires = parseTime(expiresAt);
  if (signed === undefined) return 'now must be a canonical UTC ISO time.';
  if (expires === undefined || expires <= signed) return 'expiresAt must be a canonical UTC ISO time after signing.';
  return undefined;
}

function statementDigest({ target, signedBy, reason, proof, signedAt, expiresAt }: Statement): string {
  return computeConfigHash([
    'svega-task-exception-receipt', 1, exceptionTargetId(target), signedBy, reason, proof, signedAt, expiresAt,
  ]);
}

function rootKey(signedBy: string, auth: VerdictAuthPolicy | undefined): string {
  const key = auth?.rootSigningKey;
  if (typeof key !== 'string' || key.trim() === '') throw new Error('An explicit rootSigningKey is required.');
  const roots = auth?.authorizedRoots;
  if (!Array.isArray(roots) || !roots.includes(signedBy)) throw new Error('signedBy must be listed in authorizedRoots.');
  return key;
}

function isStatement(value: Record<keyof Statement, unknown>): value is Statement {
  return statementError(value) === undefined;
}

export function isExceptionReceipt(value: unknown): value is ExceptionReceipt {
  if (!hasExactKeys(value, RECEIPT_KEYS) || !isStatement(value)) return false;
  const { digest, signature } = value;
  return typeof signature === 'string' && HEX_256.test(signature)
    && digest === statementDigest(value);
}

export function createTaskException(
  target: ExceptionTarget, approval: Approval, auth: VerdictAuthPolicy | undefined, now: string,
): ExceptionReceipt {
  if (!hasExactKeys(approval, APPROVAL_KEYS)) throw new Error('Exception approval must contain exactly signedBy, reason, proof and expiresAt.');
  const { signedBy, reason, proof, expiresAt } = approval;
  const statement = { target, signedBy, reason, proof, signedAt: now, expiresAt };
  const error = statementError(statement);
  if (error !== undefined) throw new Error(error);
  const digest = statementDigest(statement);
  const signature = signReceiptDigest(digest, rootKey(signedBy, auth));
  return Object.freeze({ ...statement, target: Object.freeze({ ...target }), digest, signature });
}

export function taskExceptionValid(
  value: unknown, target: ExceptionTarget, auth: VerdictAuthPolicy | undefined, now: string,
): value is ExceptionReceipt {
  const time = parseTime(now);
  if (time === undefined || !isExceptionTarget(target) || !isExceptionReceipt(value)) return false;
  const signed = parseTime(value.signedAt);
  const expires = parseTime(value.expiresAt);
  if (signed === undefined || expires === undefined || time < signed || time >= expires) return false;
  if (exceptionTargetId(value.target) !== exceptionTargetId(target)) return false;
  try {
    return verifyReceiptSignature(value.digest, value.signature, rootKey(value.signedBy, auth));
  } catch {
    return false;
  }
}
