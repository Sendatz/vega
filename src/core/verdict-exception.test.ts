import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ExceptionReceipt, ExceptionTarget, VerdictAuthPolicy, VerdictRecord } from '../types.js';
import { exceptionSummary } from './task-exception-text.js';
import { createTaskException } from './task-exception.js';
import { computeConfigHash } from './trust.js';
import {
  attachCountersign, checkVerdictValidity, computeVerdictReceiptDigest, loadVerdictLedger, recordTaskVerdict,
  recordVerdict, signReceiptDigest,
} from './verdict-ledger.js';

const SIGNED = '2020-01-02T00:00:00.000Z';
const NOW = '2020-01-02T00:30:00.000Z';
const LAST = '2020-01-02T00:59:59.999Z';
const EXPIRES = '2020-01-02T01:00:00.000Z';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);
const POLICY = 'e'.repeat(64);

const auth: VerdictAuthPolicy = {
  rootSigningKey: 'synthetic-root-key', verifierSigningKey: 'synthetic-verifier-key',
  authorizedRoots: ['root-r'], requireSignedReceipts: true,
};

const target: ExceptionTarget = {
  taskId: 'task-1', ownerId: 'ana', baseSha: BASE, headSha: HEAD, treeSha: 'd'.repeat(40),
  policyHash: POLICY, ruleId: 'ts/no-non-null-assertion', file: 'src/a dir ü/index.ts', line: 3, column: 7,
};

function sign(change: Partial<ExceptionTarget> = {}): ExceptionReceipt {
  return createTaskException(
    { ...target, ...change },
    { signedBy: 'root-r', reason: 'Narrowed upstream, checked twice.', proof: 'synthetic proof', expiresAt: EXPIRES },
    auth, SIGNED,
  );
}

const receipt = sign();

const legacy = {
  prRef: 'work:task-1', baseSha: BASE, headSha: HEAD, patchId: 'patch', deltaFingerprint: 'delta', policyHash: POLICY,
  ownerId: 'ana', verifierId: 'ben', decision: 'pass' as const, summary: 'Exercised.', liveEvidence: ['synthetic run'],
  gateSummary: 'tsc:pass, policy:pass', gateLoosening: [],
};

const input = { ...legacy, gateSummary: `tsc:pass, ${exceptionSummary(receipt)}`, exception: receipt };

const current = {
  currentHeadSha: HEAD, currentBaseSha: BASE, currentPatchId: 'patch', currentDeltaFingerprint: 'delta',
  currentPolicyHash: POLICY, authPolicy: auth,
};

function clock(t: TestContext, now = NOW): void {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) });
}

function ledgerPath(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'svega verdict ü '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'verdicts.json');
}

function sealed(change: Partial<VerdictRecord> = {}): VerdictRecord {
  const record = { ...input, recordedAt: NOW, ...change };
  const receiptDigest = computeVerdictReceiptDigest(record);
  return { ...record, receiptDigest, signature: signReceiptDigest(receiptDigest, 'synthetic-verifier-key') };
}

const conflicting: readonly (readonly [string, Partial<VerdictRecord>])[] = [
  ['another base', { baseSha: OTHER }],
  ['another head', { headSha: OTHER }],
  ['another policy', { policyHash: 'f'.repeat(64) }],
  ['no policy', { policyHash: '' }],
  ['another owner', { ownerId: 'cat' }],
  ['padded owner', { ownerId: 'ana ' }],
  ['another task ref', { prRef: 'work:task-2' }],
  ['malformed task ref', { prRef: 'work:task-01' }],
  ['empty task ref', { prRef: 'work:' }],
  ['verifier is signer', { verifierId: 'root-r' }],
  ['verifier is signer in another case', { verifierId: ' ROOT-R ' }],
  ['verifier is owner', { verifierId: 'ana' }],
  ['summary omitted', { gateSummary: 'tsc:pass' }],
  ['summary altered', { gateSummary: `${input.gateSummary} extra` }],
  ['extra unbacked entry', { gateSummary: `${input.gateSummary}, policy:exception src/other.ts:1:1` }],
  ['receipt of another target', { exception: sign({ line: 4 }) }],
];

test('a matching exception is recorded, retained in the verifier proof and accepted', async (t) => {
  clock(t);
  const path = ledgerPath(t);
  const stored = await recordVerdict(path, input, auth);
  assert.deepEqual(stored.exception, receipt);
  assert.deepEqual(await loadVerdictLedger(path), [stored]);
  assert.equal(stored.receiptDigest, computeVerdictReceiptDigest(stored));
  assert.deepEqual(checkVerdictValidity({ record: stored, ...current }), {
    valid: true, carriedByPatchId: false, reason: 'Verdict matches the current head.',
  });
  const { exception: _exception, ...stripped } = stored;
  assert.notEqual(computeVerdictReceiptDigest(stripped), stored.receiptDigest);
  assert.equal(checkVerdictValidity({ record: stripped, ...current }).valid, false);
});

test('a pull request ref does not need a task ref', async (t) => {
  clock(t);
  const stored = await recordVerdict(ledgerPath(t), { ...input, prRef: '#7' }, auth);
  assert.equal(checkVerdictValidity({ record: stored, ...current }).valid, true);
});

test('the digest of a verdict without an exception is unchanged', () => {
  assert.equal(computeVerdictReceiptDigest(legacy), computeConfigHash(legacy));
});

test('missing or conflicting exception bindings are never recorded or accepted', async (t) => {
  clock(t);
  const path = ledgerPath(t);
  for (const [label, change] of conflicting) {
    for (const decision of ['pass', 'fail'] as const) {
      await assert.rejects(recordVerdict(path, { ...input, ...change, decision }, auth), Error, `${label} ${decision}`);
    }
    assert.equal(checkVerdictValidity({ record: sealed(change), ...current }).valid, false, label);
  }
  assert.deepEqual(await loadVerdictLedger(path), []);
});

test('a policy exception summary without a receipt is rejected', async (t) => {
  clock(t);
  const path = ledgerPath(t);
  for (const gateSummary of [input.gateSummary, 'policy:exception', 'tsc:pass,policy:exception x']) {
    const record = { ...legacy, gateSummary };
    await assert.rejects(recordVerdict(path, record, auth), /exception/i, gateSummary);
    const { exception: _exception, ...unbacked } = sealed({ gateSummary });
    const receiptDigest = computeVerdictReceiptDigest(unbacked);
    const signature = signReceiptDigest(receiptDigest, 'synthetic-verifier-key');
    assert.match(checkVerdictValidity({ record: { ...unbacked, receiptDigest, signature }, ...current }).reason, /exception/i);
  }
  assert.deepEqual(await loadVerdictLedger(path), []);
});

test('passing verdicts require an unexpired exception from a current Root', async (t) => {
  clock(t, SIGNED);
  const path = ledgerPath(t);
  await recordVerdict(path, input, auth);
  t.mock.timers.setTime(Date.parse(LAST));
  const stored = await recordVerdict(path, input, auth);
  assert.equal(checkVerdictValidity({ record: stored, ...current }).valid, true);
  for (const authPolicy of [
    { ...auth, authorizedRoots: ['root-s'] },
    { ...auth, rootSigningKey: 'rotated-synthetic-key' },
    { verifierSigningKey: 'synthetic-verifier-key' },
  ]) {
    assert.equal(checkVerdictValidity({ record: stored, ...current, authPolicy }).valid, false);
    await assert.rejects(recordVerdict(path, input, authPolicy), /exception/i);
  }
  const { authPolicy: _authPolicy, ...unauthenticated } = current;
  assert.equal(checkVerdictValidity({ record: stored, ...unauthenticated }).valid, false);
  for (const now of ['2020-01-01T23:59:59.999Z', EXPIRES]) {
    t.mock.timers.setTime(Date.parse(now));
    assert.match(checkVerdictValidity({ record: stored, ...current }).reason, /exception/i, now);
    for (const decision of ['pass', 'pass-notes'] as const) {
      await assert.rejects(recordVerdict(path, { ...input, decision }, auth), /exception/i, `${decision} ${now}`);
    }
  }
  assert.deepEqual(await loadVerdictLedger(path), [stored]);
});

test('an expired receipt stays readable and a denial stays writable', async (t) => {
  clock(t);
  const path = ledgerPath(t);
  const passed = await recordVerdict(path, input, auth);
  t.mock.timers.setTime(Date.parse(EXPIRES));
  assert.deepEqual(await loadVerdictLedger(path), [passed]);
  const denied = await recordVerdict(path, { ...input, decision: 'fail' }, auth);
  assert.deepEqual(denied.exception, receipt);
  assert.deepEqual(await loadVerdictLedger(path), [denied]);
});

test('a task verdict enforces the exception and keeps rejection history', async (t) => {
  clock(t);
  const path = ledgerPath(t);
  const context = { taskId: 'task-1', treeSha: target.treeSha };
  const deltaFingerprint = `v2:${'1'.repeat(64)}`;
  const task = { ...input, deltaFingerprint };
  for (const [label, change] of conflicting) {
    await assert.rejects(recordTaskVerdict(path, { ...task, ...change }, context, auth), Error, label);
  }
  await assert.rejects(recordTaskVerdict(path, { ...legacy, deltaFingerprint, gateSummary: input.gateSummary }, context, auth), /exception/i);
  assert.deepEqual(await loadVerdictLedger(path), []);
  const passed = await recordTaskVerdict(path, task, context, auth);
  assert.deepEqual(passed.exception, receipt);
  assert.equal(checkVerdictValidity({ record: passed, ...current, currentDeltaFingerprint: deltaFingerprint }).valid, true);
  t.mock.timers.setTime(Date.parse(EXPIRES));
  await assert.rejects(recordTaskVerdict(path, task, context, auth), /exception/i);
  const denied = await recordTaskVerdict(path, { ...task, decision: 'fail' }, context, auth);
  assert.deepEqual(denied.exception, receipt);
  assert.deepEqual(denied.rejectionHistory, [{ headSha: HEAD, treeSha: target.treeSha, deltaFingerprint }]);
  await assert.rejects(recordTaskVerdict(path, task, context, auth), /already rejected/);
  assert.deepEqual(await loadVerdictLedger(path), [denied]);
});

test('a countersign cannot renew an expired exception', async (t) => {
  clock(t);
  const path = ledgerPath(t);
  const stored = await recordVerdict(path, input, auth);
  const countersign = { signedBy: 'root-r', reason: 'Reviewed.', verifierProofRef: 'proof', patchId: 'patch' };
  const signed = await attachCountersign(path, stored.prRef, countersign, auth);
  assert.equal(checkVerdictValidity({ record: signed, ...current, requireCountersign: true }).valid, true);
  t.mock.timers.setTime(Date.parse(EXPIRES));
  await assert.rejects(attachCountersign(path, stored.prRef, countersign, auth), /exception/i);
  assert.deepEqual(await loadVerdictLedger(path), [signed]);
});

test('an exception never carries by patch and needs every fresh value', async (t) => {
  clock(t);
  const record = sealed();
  const moved = { ...current, currentHeadSha: OTHER };
  const { exception: _exception, ...plain } = input;
  const unexcepted = { ...plain, gateSummary: legacy.gateSummary, recordedAt: NOW };
  const digest = computeVerdictReceiptDigest(unexcepted);
  const signature = signReceiptDigest(digest, 'synthetic-verifier-key');
  assert.equal(checkVerdictValidity({ record: { ...unexcepted, receiptDigest: digest, signature }, ...moved }).carriedByPatchId, true);
  assert.match(checkVerdictValidity({ record, ...moved }).reason, /exception never carries/);
  const { currentBaseSha: _base, ...noBase } = current;
  const { currentPolicyHash: _policy, ...noPolicy } = current;
  for (const stale of [
    noBase, noPolicy, { ...current, currentBaseSha: OTHER }, { ...current, currentPatchId: 'other' },
    { ...current, currentPolicyHash: 'f'.repeat(64) }, { ...current, currentDeltaFingerprint: 'other' },
  ]) assert.equal(checkVerdictValidity({ record, ...stale }).valid, false, JSON.stringify(stale));
});

test('a malformed exception makes the ledger invalid', async (t) => {
  const path = ledgerPath(t);
  const { signature: _signature, ...unsigned } = receipt;
  for (const exception of [
    null, 'receipt', [], {}, unsigned, { ...receipt, extra: true }, { ...receipt, digest: '0'.repeat(64) },
    { ...receipt, target: { ...target, line: '3' } }, { ...receipt, expiresAt: SIGNED },
  ]) {
    writeFileSync(path, JSON.stringify([{ ...sealed(), exception }]));
    await assert.rejects(loadVerdictLedger(path), /Invalid verdict ledger/, JSON.stringify(exception));
  }
  writeFileSync(path, JSON.stringify([sealed()]));
  assert.equal(JSON.stringify(await loadVerdictLedger(path)), readFileSync(path, 'utf8'));
});
