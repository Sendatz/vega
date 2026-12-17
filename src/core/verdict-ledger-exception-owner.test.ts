import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ExceptionTarget, VerdictAuthPolicy, VerdictRecord } from '../types.js';
import { exceptionSummary } from './task-exception-text.js';
import { createTaskException } from './task-exception.js';
import {
  attachCountersign, checkVerdictValidity, computeVerdictReceiptDigest, loadVerdictLedger, recordVerdict,
  saveVerdictLedger, signReceiptDigest,
} from './verdict-ledger.js';

const SIGNED = '2020-01-02T00:00:00.000Z';
const NOW = '2020-01-02T00:30:00.000Z';
const EXPIRES = '2020-01-02T01:00:00.000Z';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const POLICY = 'e'.repeat(64);
const REJECTED = 'Policy exception requires a verifier other than its owner.';
const SIGNER_REJECTED = 'Policy exception requires a verifier other than its signer.';

const auth: VerdictAuthPolicy = {
  rootSigningKey: 'synthetic-root-key', verifierSigningKey: 'synthetic-verifier-key',
  authorizedRoots: ['charlie'], requireSignedReceipts: true,
};

const target: ExceptionTarget = {
  taskId: 'task-1', ownerId: 'anna', baseSha: BASE, headSha: HEAD, treeSha: 'd'.repeat(40),
  policyHash: POLICY, ruleId: 'ts/no-non-null-assertion', file: 'src/index.ts', line: 3, column: 7,
};

const exception = createTaskException(
  target, { signedBy: 'charlie', reason: 'Narrowed upstream, checked twice.', proof: 'synthetic proof', expiresAt: EXPIRES },
  auth, SIGNED,
);

const input = {
  prRef: 'work:task-1', baseSha: BASE, headSha: HEAD, patchId: 'patch', deltaFingerprint: 'delta', policyHash: POLICY,
  ownerId: 'anna', verifierId: 'ben', decision: 'pass' as const, summary: 'Exercised.', liveEvidence: ['synthetic run'],
  gateSummary: `tsc:pass, ${exceptionSummary(exception)}`, gateLoosening: [], exception,
};

const current = {
  currentHeadSha: HEAD, currentBaseSha: BASE, currentPatchId: 'patch', currentDeltaFingerprint: 'delta',
  currentPolicyHash: POLICY, authPolicy: auth,
};

const ownerVariants = ['ANNA', 'Anna', ' ANNA ', '\tAnNa\n'];

function ledgerPath(t: TestContext): string {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(NOW) });
  const dir = mkdtempSync(join(tmpdir(), 'svega exception owner '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'verdicts.json');
}

function sealed(change: Partial<VerdictRecord>): VerdictRecord {
  const record = { ...input, recordedAt: NOW, ...change };
  const receiptDigest = computeVerdictReceiptDigest(record);
  return { ...record, receiptDigest, signature: signReceiptDigest(receiptDigest, 'synthetic-verifier-key') };
}

test('the owner cannot verify their own exception under a case or whitespace variant', async (t) => {
  const path = ledgerPath(t);
  for (const verifierId of ownerVariants) {
    for (const decision of ['pass', 'pass-notes', 'fail'] as const) {
      await assert.rejects(recordVerdict(path, { ...input, verifierId, decision }, auth), { message: REJECTED });
    }
  }
  assert.deepEqual(await loadVerdictLedger(path), []);
});

test('an owner padded with whitespace is still rejected', async (t) => {
  const path = ledgerPath(t);
  await assert.rejects(recordVerdict(path, { ...input, verifierId: ' anna\t' }, auth), /independent verifier/);
  assert.equal(checkVerdictValidity({ record: sealed({ verifierId: ' anna\t' }), ...current }).valid, false);
});

test('a previously stored owner-variant verdict has no authority', async (t) => {
  const path = ledgerPath(t);
  const countersign = { signedBy: 'charlie', reason: 'Reviewed.', verifierProofRef: 'proof', patchId: 'patch' };
  for (const verifierId of ownerVariants) {
    const stale = sealed({ verifierId });
    await saveVerdictLedger(path, [stale]);
    assert.deepEqual(await loadVerdictLedger(path), [stale]);
    assert.deepEqual(checkVerdictValidity({ record: stale, ...current }), {
      valid: false, carriedByPatchId: false, reason: REJECTED,
    });
    await assert.rejects(attachCountersign(path, stale.prRef, countersign, auth), { message: REJECTED });
    assert.deepEqual(await loadVerdictLedger(path), [stale]);
  }
});

test('the signer stays rejected and an independent verifier stays accepted', async (t) => {
  const path = ledgerPath(t);
  for (const verifierId of ['charlie', ' CHARLIE ']) {
    await assert.rejects(recordVerdict(path, { ...input, verifierId }, auth), { message: SIGNER_REJECTED });
  }
  for (const verifierId of ['ben', 'annabel']) {
    const stored = await recordVerdict(path, { ...input, verifierId }, auth);
    assert.equal(checkVerdictValidity({ record: stored, ...current }).valid, true, verifierId);
  }
});

test('a verdict without an exception keeps its existing owner comparison', async (t) => {
  const path = ledgerPath(t);
  const { exception: _exception, ...plain } = input;
  const stored = await recordVerdict(path, { ...plain, verifierId: 'ANNA', gateSummary: 'tsc:pass' }, auth);
  assert.equal(checkVerdictValidity({ record: stored, ...current }).valid, true);
});
