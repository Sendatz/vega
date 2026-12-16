import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExceptionReceipt, ExceptionTarget, VerdictAuthPolicy } from '../types.js';
import { createTaskException, isExceptionReceipt, taskExceptionValid } from './task-exception.js';
import { signReceiptDigest } from './receipt-signature.js';
import { exceptionTargetId } from './task-exception-target.js';
import { computeConfigHash } from './trust.js';

const target: ExceptionTarget = {
  taskId: 'task-756', ownerId: 'owner-a', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
  treeSha: 'c'.repeat(40), policyHash: 'd'.repeat(64), ruleId: 'ts/no-non-null-assertion',
  file: 'src/日本 語/value.ts', line: 3, column: 9,
};
const auth: VerdictAuthPolicy = { rootSigningKey: 'synthetic-root-key', authorizedRoots: ['root-r', 'owner-a', 'OWNER-A'] };
const approval = {
  signedBy: 'root-r', reason: 'Narrowing is proven upstream.', proof: 'synthetic proof',
  expiresAt: '2030-01-02T00:00:00Z',
};
const now = '2030-01-01T00:00:00.000Z';
const receipt = createTaskException(target, approval, auth, now);

function seal(change: Partial<ExceptionReceipt>): ExceptionReceipt {
  const next = { ...receipt, ...change };
  const digest = computeConfigHash([
    'svega-task-exception-receipt', 1, exceptionTargetId(next.target),
    next.signedBy, next.reason, next.proof, next.signedAt, next.expiresAt,
  ]);
  return { ...next, digest, signature: signReceiptDigest(digest, 'synthetic-root-key') };
}

test('signs one finding and validates it after persistence', () => {
  const stored: unknown = JSON.parse(JSON.stringify(receipt));
  assert.equal(isExceptionReceipt(stored), true);
  assert.equal(taskExceptionValid(stored, target, auth, now), true);
  assert.deepEqual(Object.keys(receipt).sort(), [
    'digest', 'expiresAt', 'proof', 'reason', 'signature', 'signedAt', 'signedBy', 'target',
  ]);
  assert.deepEqual(receipt.target, target);
  assert.equal(receipt.signedAt, now);
  assert.notEqual(receipt.target, target);
  assert.equal(Object.isFrozen(receipt) && Object.isFrozen(receipt.target), true);
});

test('rejects every tampered statement or target field', () => {
  const statements: Partial<ExceptionReceipt>[] = [
    { signedBy: 'root-s' }, { reason: 'other' }, { proof: 'other' }, { signedAt: '2029-12-31T00:00:00Z' },
    { expiresAt: '2031-01-02T00:00:00Z' }, { digest: 'e'.repeat(64) },
  ];
  const targets: Partial<ExceptionTarget>[] = [
    { taskId: 'task-757' }, { ownerId: 'owner-b' }, { baseSha: 'e'.repeat(40) }, { headSha: 'e'.repeat(40) },
    { treeSha: 'e'.repeat(40) }, { policyHash: 'e'.repeat(64) }, { file: 'other/日本 語/value.ts' }, { line: 4 }, { column: 10 },
  ];
  const widened = { ...auth, authorizedRoots: ['root-r', 'root-s'] };
  for (const change of statements) {
    assert.equal(taskExceptionValid({ ...receipt, ...change }, target, widened, now), false, JSON.stringify(change));
  }
  for (const change of targets) {
    const changed = { ...target, ...change };
    assert.equal(taskExceptionValid(receipt, changed, auth, now), false, JSON.stringify(change));
    assert.equal(isExceptionReceipt({ ...receipt, target: changed }), false, JSON.stringify(change));
  }
  for (const signature of ['e'.repeat(64), receipt.signature.toUpperCase(), receipt.signature.slice(1)]) {
    assert.equal(taskExceptionValid({ ...receipt, signature }, target, auth, now), false, signature);
  }
});

test('requires exact keys and complete data', () => {
  const { proof: _proof, ...noProof } = receipt;
  const { signature: _signature, ...unsigned } = receipt;
  const { column: _column, ...partial } = target;
  const rejected: unknown[] = [
    undefined, null, 'x', [], [receipt], {}, noProof, unsigned, { ...receipt, global: true },
    { ...noProof, evidence: receipt.proof }, { ...receipt, [Symbol('s')]: 1 }, Object.create(receipt),
    { ...receipt, target: partial }, { ...receipt, target: { ...target, global: true } }, { ...receipt, reason: 1 },
    { prRef: '1', signedBy: 'root-r', reason: 'legacy', verifierProofRef: 'x', receiptDigest: receipt.digest },
  ];
  for (const value of rejected) {
    assert.equal(isExceptionReceipt(value), false);
    assert.equal(taskExceptionValid(value, target, auth, now), false);
  }
  const incomplete: unknown = partial;
  assert.equal(taskExceptionValid(receipt, incomplete as ExceptionTarget, auth, now), false);
});

test('accepts only the configured root key and listed roots', () => {
  const policies: (VerdictAuthPolicy | undefined)[] = [
    undefined, {}, { authorizedRoots: ['root-r'] }, { rootSigningKey: 'synthetic-root-key' },
    { ...auth, rootSigningKey: 'rotated-synthetic-key' }, { ...auth, rootSigningKey: '  ' },
    { ...auth, authorizedRoots: [] }, { ...auth, authorizedRoots: ['ROOT-R', ' root-r'] },
    { signingKey: 'synthetic-root-key', verifierSigningKey: 'synthetic-root-key', authorizedRoots: ['root-r'] },
  ];
  for (const policy of policies) {
    assert.equal(taskExceptionValid(receipt, target, policy, now), false, JSON.stringify(policy));
    if (policy?.rootSigningKey !== 'rotated-synthetic-key') {
      assert.throws(() => createTaskException(target, approval, policy, now), /root/iu, JSON.stringify(policy));
    }
  }
});

test('rejects the owner, blank text and control text even when signed', () => {
  const roots = ['owner-a', 'OWNER-A', '', ' ', ' root-r', 'root\n'];
  const policy = { ...auth, authorizedRoots: roots };
  for (const signedBy of roots) {
    assert.throws(() => createTaskException(target, { ...approval, signedBy }, policy, now), /signedBy/u, signedBy);
    assert.equal(taskExceptionValid(seal({ signedBy }), target, policy, now), false, signedBy);
  }
  assert.deepEqual(seal({}), receipt);
  const invalid: Partial<ExceptionReceipt>[] = [
    { reason: ' ' }, { proof: 'a\u0000b' }, { signedAt: '2030-01-01' }, { expiresAt: '2030-02-30T00:00:00Z' },
  ];
  for (const change of invalid) assert.equal(isExceptionReceipt(seal(change)), false, JSON.stringify(change));
  for (const text of ['', '  ', 'a\u0000b', 'a\nb', 'a\u0085b']) {
    assert.throws(() => createTaskException(target, { ...approval, reason: text }, auth, now), /reason/u);
    assert.throws(() => createTaskException(target, { ...approval, proof: text }, auth, now), /proof/u);
  }
  const extra = { ...approval, global: true };
  assert.throws(() => createTaskException(target, extra, auth, now), /approval/u);
});

test('enforces signedAt <= now < expiresAt to the millisecond', () => {
  const at = (time: string): boolean => taskExceptionValid(receipt, target, auth, time);
  assert.equal(at('2029-12-31T23:59:59.999Z'), false);
  assert.equal(at('2030-01-01T00:00:00Z'), true);
  assert.equal(at('2030-01-01T23:59:59.999Z'), true);
  assert.equal(at('2030-01-02T00:00:00.000Z'), false);
  assert.equal(at('2030-01-02T00:00:00.001Z'), false);
  for (const expiresAt of [now, '2029-12-31T00:00:00Z']) {
    assert.throws(() => createTaskException(target, { ...approval, expiresAt }, auth, now), /expiresAt/u);
  }
});

test('accepts only canonical UTC dates', () => {
  const malformed = [
    '', '2030-01-01', '2030-01-01T12:00:00', '2030-01-01T12:00:00+00:00', '2030-01-01t12:00:00z',
    '2030-01-01T12:00:00.1Z', '2030-02-30T12:00:00Z', '2030-01-01T24:00:00Z', '2030-13-01T00:00:00Z',
    ' 2030-01-01T12:00:00Z', '2030-01-01T12:00:00Z\n',
  ];
  for (const time of malformed) {
    assert.equal(taskExceptionValid(receipt, target, auth, time), false, time);
    assert.throws(() => createTaskException(target, approval, auth, time), /now/u, time);
    assert.throws(() => createTaskException(target, { ...approval, expiresAt: time }, auth, now), /expiresAt/u, time);
  }
  const millis = createTaskException(target, { ...approval, expiresAt: '2032-02-29T00:00:00.500Z' }, auth, '2030-01-01T00:00:00Z');
  assert.equal(taskExceptionValid(millis, target, auth, now), true);
});
