import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { VerdictRecord } from '../types.js';
import {
  attachCountersign, checkVerdictValidity, loadVerdictLedger, recordVerdict, signReceiptDigest,
} from './verdict-ledger.js';
import { countersignInput, fixture, loosened, verdictInput } from './verdict-landing.test.fixture.js';

test('requires a separate patch-bound countersign for a loosened gate', async (t) => {
  const { ledger } = await fixture(t);
  const signedAt = new Date().toISOString();
  await assert.rejects(recordVerdict(ledger, verdictInput({ gateLoosening: loosened })), /countersign/i);
  for (const countersign of [
    { ...countersignInput, signedBy: ' owner ', signedAt },
    { ...countersignInput, patchId: 'different', signedAt },
  ]) {
    await assert.rejects(recordVerdict(ledger, verdictInput({ gateLoosening: loosened, countersign })), /countersign/i);
  }
  const countersign = { ...countersignInput, signedAt };
  const record = await recordVerdict(ledger, verdictInput({ gateLoosening: loosened, countersign }));
  assert.equal(record.countersign?.signedBy, countersign.signedBy);
  assert.equal(record.countersign?.prRef, record.prRef);
});

test('attaches a countersign only to the matching stored PR patch', async (t) => {
  const { ledger } = await fixture(t);
  await recordVerdict(ledger, verdictInput({ decision: 'fail', gateLoosening: loosened }));
  await assert.rejects(attachCountersign(ledger, '#43', countersignInput), /no verdict/i);
  await assert.rejects(attachCountersign(ledger, '#42', { ...countersignInput, patchId: 'revised' }), /countersign/i);
  await assert.rejects(attachCountersign(ledger, '#42', { ...countersignInput, signedBy: 'owner' }), /countersign/i);
  const attached = await attachCountersign(ledger, '#42', countersignInput);
  assert.equal(attached.decision, 'fail');
  assert.equal(attached.countersign?.signedBy, 'root');
  assert.ok(Number.isFinite(Date.parse(attached.countersign?.signedAt ?? '')));
  assert.deepEqual(await loadVerdictLedger(ledger), [attached]);
});

test('verifies authenticated receipts and rejects ledger tampering, invalid signatures, and unauthorized identities', async (t) => {
  const { ledger } = await fixture(t);
  const authPolicy = { signingKey: 'fixture-secret', authorizedVerifiers: ['verifier'], authorizedRoots: ['root'], requireSignedReceipts: true };
  const verdict = verdictInput({ deltaFingerprint: 'delta', policyHash: 'policy', gateLoosening: loosened });
  const root = { ...countersignInput, signedAt: '2026-10-01T12:00:00Z' };
  await assert.rejects(recordVerdict(ledger, verdictInput({ liveEvidence: ['valid', '  '] })), /live evidence/i);
  await assert.rejects(recordVerdict(ledger, verdictInput({ verifierId: 'outsider' }), authPolicy), /authorized verifier/i);
  const record = await recordVerdict(ledger, { ...verdict, countersign: root }, authPolicy);
  assert.match(record.receiptDigest ?? '', /^[a-f0-9]{64}$/);
  assert.match(record.signature ?? '', /^[a-f0-9]{64}$/);
  assert.match(record.countersign?.receiptDigest ?? '', /^[a-f0-9]{64}$/);
  assert.match(record.countersign?.signature ?? '', /^[a-f0-9]{64}$/);
  assert.equal(record.countersign?.prRef, record.prRef);
  assert.equal(record.countersign?.baseSha, record.baseSha);
  assert.equal(record.countersign?.headSha, record.headSha);
  assert.equal(record.countersign?.deltaFingerprint, record.deltaFingerprint);
  const check = (candidate: VerdictRecord) => {
    const options = { record: candidate, currentHeadSha: record.headSha, currentPatchId: record.patchId, authPolicy };
    return checkVerdictValidity(options);
  };
  assert.equal(check(record).valid, true);
  await assert.rejects(recordVerdict(ledger, { ...verdict, countersign: root, signature: '0'.repeat(64) }, authPolicy), /signature/i);
  await assert.rejects(attachCountersign(ledger, record.prRef, { ...root, signedBy: 'outsider' }, authPolicy), /authorized Root/i);
  await assert.rejects(attachCountersign(ledger, record.prRef, { ...root, verifierProofRef: '  ' }, authPolicy), /countersign/i);
  await assert.rejects(attachCountersign(ledger, record.prRef, { ...root, headSha: 'different' }, authPolicy), /countersign/i);
  await assert.rejects(attachCountersign(ledger, record.prRef, { ...root, signature: '0'.repeat(64) }, authPolicy), /signature/i);
  await writeFile(ledger, JSON.stringify([{ ...record, liveEvidence: ['forged.json'] }]));
  const [tampered] = await loadVerdictLedger(ledger);
  assert.ok(tampered);
  assert.match(check(tampered).reason, /receipt digest/i);
  assert.match(check({ ...record, signature: '0'.repeat(64) }).reason, /signature/i);
});

test('binds the displayed verifier summary to the verdict receipt', async (t) => {
  const { ledger } = await fixture(t);
  const authPolicy = { signingKey: 'fixture-secret', requireSignedReceipts: true };
  const original = await recordVerdict(ledger, verdictInput(), authPolicy);
  const current = { currentHeadSha: original.headSha, currentPatchId: original.patchId, authPolicy };
  assert.equal(checkVerdictValidity({ record: original, ...current }).valid, true);
  const changed = { ...original, summary: 'Made up a different verifier claim' };
  assert.deepEqual(checkVerdictValidity({ record: changed, ...current }), {
    valid: false, carriedByPatchId: false, reason: 'Verdict: Receipt digest does not match.',
  });
});

test('separates verifier signatures from Root countersignatures', async (t) => {
  const { ledger } = await fixture(t);
  const authPolicy = {
    verifierSigningKey: 'verifier-secret', rootSigningKey: 'root-secret', signingKey: 'legacy-secret', requireSignedReceipts: true,
  };
  const original = await recordVerdict(ledger, verdictInput(), authPolicy);
  const record = await attachCountersign(ledger, original.prRef, countersignInput, authPolicy);
  const { receiptDigest, countersign } = record;
  assert.ok(receiptDigest && countersign?.receiptDigest);
  assert.equal(record.signature, signReceiptDigest(receiptDigest, authPolicy.verifierSigningKey));
  assert.equal(countersign.signature, signReceiptDigest(countersign.receiptDigest, authPolicy.rootSigningKey));
  const current = { currentHeadSha: record.headSha, currentPatchId: record.patchId, authPolicy };
  assert.equal(checkVerdictValidity({ record, ...current }).valid, true);

  const rootSignedVerdict = { ...record, signature: signReceiptDigest(receiptDigest, authPolicy.rootSigningKey) };
  const verifierSignedCountersign = { ...countersign, signature: signReceiptDigest(countersign.receiptDigest, authPolicy.verifierSigningKey) };
  await assert.rejects(recordVerdict(ledger, rootSignedVerdict, authPolicy), /receipt signature/i);
  await assert.rejects(attachCountersign(ledger, record.prRef, verifierSignedCountersign, authPolicy), /receipt signature/i);
  assert.deepEqual(checkVerdictValidity({ record: rootSignedVerdict, ...current }), {
    valid: false, carriedByPatchId: false, reason: 'Verdict: Receipt signature is missing or invalid.',
  });
  assert.deepEqual(checkVerdictValidity({ record: { ...record, countersign: verifierSignedCountersign }, ...current }), {
    valid: false, carriedByPatchId: false, reason: 'Countersign: Receipt signature is missing or invalid.',
  });
});

test('requires the Root key for signed countersigns even when the verifier key is available', async (t) => {
  const { ledger } = await fixture(t);
  const authPolicy = { verifierSigningKey: 'verifier-secret', requireSignedReceipts: true };
  const original = await recordVerdict(ledger, verdictInput(), { ...authPolicy, signingKey: authPolicy.verifierSigningKey });
  const rootPolicy = { ...authPolicy, rootSigningKey: 'root-secret', signingKey: authPolicy.verifierSigningKey };
  const record = await attachCountersign(ledger, original.prRef, countersignInput, rootPolicy);
  await assert.rejects(attachCountersign(ledger, record.prRef, countersignInput, authPolicy), /Root signing key is required to verify countersign/);
  const result = checkVerdictValidity({
    record, currentHeadSha: record.headSha, currentPatchId: record.patchId, authPolicy, requireCountersign: true,
  });
  assert.equal(result.valid, false);
  assert.match(result.reason, /Root signing key is required to verify countersign/);
});
