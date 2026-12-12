import assert from 'node:assert/strict';
import test from 'node:test';
import { createFeatureReceipt, verifyFeatureReceipt, type FeatureObservation } from './feature-receipt.js';

const signingKey = 'receipt-key';
const observation: FeatureObservation = {
  featureId: 'export',
  driverId: 'cli',
  expected: 'file written',
  observed: 'file written',
  command: 'app export --token s3cret',
  exitCode: 0,
  stdoutSha256: '1'.repeat(64),
  stderrSha256: '2'.repeat(64),
  artifacts: [{ path: 'out/a.csv', sha256: '3'.repeat(64) }],
};
const revision = {
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  trunkSha: 'c'.repeat(40),
  candidateTreeSha: 'd'.repeat(40),
  policyDigest: 'e'.repeat(64),
  ownerId: 'builder-1',
  verifierId: 'reviewer-1',
};
const input = { ...revision, features: [observation] };
const expected = { headSha: revision.headSha, ownerId: revision.ownerId, unattended: true, signingKey };

function failureOf(candidate: unknown, expectation: Parameters<typeof verifyFeatureReceipt>[1] = expected): string | undefined {
  const result = verifyFeatureReceipt(candidate, expectation);
  return result.valid ? undefined : result.failure;
}

test('a signed receipt verifies after a JSON round trip with reordered keys', () => {
  const receipt = createFeatureReceipt({ ...input, signingKey });
  const stored: unknown = JSON.parse(JSON.stringify({
    proof: receipt.proof, body: Object.fromEntries(Object.entries(receipt.body).reverse()),
  }));
  assert.deepEqual(verifyFeatureReceipt(stored, expected), { valid: true, proof: receipt.proof });
});

test('the receipt holds digests instead of command or result text', () => {
  const serialized = JSON.stringify(createFeatureReceipt({ ...input, signingKey }));
  for (const value of ['s3cret', 'file written', signingKey]) assert.equal(serialized.includes(value), false, value);
});

test('unattended verification rejects absent keys, bad signatures, edits, and malformed input', () => {
  const receipt = createFeatureReceipt({ ...input, signingKey });
  const unsigned = createFeatureReceipt(input);
  const { signingKey: _key, ...keyless } = expected;
  assert.equal(failureOf(receipt, keyless), 'key-missing');
  assert.equal(failureOf(receipt, { ...expected, signingKey: ' ' }), 'key-missing');
  assert.equal(failureOf(unsigned), 'signature-missing');
  assert.equal(failureOf(unsigned, { ...keyless, unattended: false }), undefined);
  assert.equal(failureOf(receipt, { ...expected, signingKey: 'other' }), 'signature-invalid');
  assert.equal(failureOf({ ...receipt, body: { ...receipt.body, candidateTreeSha: 'f'.repeat(40) } }), 'tampered');
  for (const candidate of [null, {}, { proof: receipt.proof }]) assert.equal(failureOf(candidate), 'malformed');
});
