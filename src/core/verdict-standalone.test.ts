import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { VerdictAuthPolicy, VerdictRecord } from '../types.js';
import { resolveCacheRoot, writeJsonAtomic } from './cache.js';
import { acquireLock, releaseLock, waitForInProcessLockContention } from './lock.js';
import {
  computeVerdictReceiptDigest, loadVerdictLedger, recordStandaloneVerdict, recordVerdict, signReceiptDigest,
} from './verdict-ledger.js';

type StandaloneInput = Omit<VerdictRecord, 'recordedAt' | 'rejectionHistory'> & { readonly deltaFingerprint: string };

interface Change {
  readonly headSha: string;
  readonly treeSha: string;
  readonly deltaFingerprint: string;
}

function change(head: string, tree: string, delta: string): Change {
  return { headSha: head.repeat(40), treeSha: tree.repeat(40), deltaFingerprint: `v2:${delta.repeat(64)}` };
}

const a = change('a', 'b', '1');
const b = change('c', 'd', '2');
const fresh = change('e', 'f', '3');
const rejection = 'This change was already rejected. Modify the change and run checks again.';

function input(candidate: Change, overrides: Partial<StandaloneInput> = {}): StandaloneInput {
  return {
    prRef: '42', headSha: candidate.headSha, deltaFingerprint: candidate.deltaFingerprint, baseSha: 'base',
    patchId: 'patch', ownerId: 'owner', verifierId: 'verifier', decision: 'pass', summary: 'Observed expected output',
    liveEvidence: ['evidence/receipt.json'], gateSummary: 'All checks passed', gateLoosening: [], ...overrides,
  };
}

function record(
  ledger: string, candidate: Change, overrides: Partial<StandaloneInput> = {}, authPolicy?: VerdictAuthPolicy,
): Promise<VerdictRecord> {
  return recordStandaloneVerdict(ledger, input(candidate, overrides), candidate.treeSha, authPolicy);
}

function fail(ledger: string, candidate: Change, prRef = '42'): Promise<VerdictRecord> {
  return record(ledger, candidate, { prRef, decision: 'fail', liveEvidence: [] });
}

async function fixture(t: TestContext): Promise<string> {
  const cache = resolveCacheRoot();
  await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(join(cache, 'verdict standalone テスト '));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, 'evidence', 'verdicts.json');
}

async function assertDeniedWithoutWrite(
  ledger: string, attempt: () => Promise<VerdictRecord>, expected: RegExp | { message: string } | typeof TypeError,
): Promise<void> {
  const before = await readFile(ledger, 'utf8');
  await assert.rejects(attempt(), expected);
  assert.equal(await readFile(ledger, 'utf8'), before);
}

test('keeps an earlier rejected change after a later one fails', async (t) => {
  const ledger = await fixture(t);
  await fail(ledger, a);
  const second = await fail(ledger, b);

  assert.deepEqual(second.rejectionHistory, [a, b]);
  for (const decision of ['pass', 'pass-notes'] as const) {
    await assertDeniedWithoutWrite(ledger, () => record(ledger, a, { decision }), { message: rejection });
  }
});

test('matches the same head, tree, or nonempty delta on its own', async (t) => {
  const ledger = await fixture(t);
  await fail(ledger, a);
  await fail(ledger, b);

  for (const candidate of [
    { ...fresh, headSha: a.headSha }, { ...fresh, treeSha: a.treeSha }, { ...fresh, deltaFingerprint: a.deltaFingerprint },
  ]) {
    await assertDeniedWithoutWrite(ledger, () => record(ledger, candidate), { message: rejection });
  }
});

test('does not treat an empty delta as a repeated change', async (t) => {
  const ledger = await fixture(t);
  await fail(ledger, { ...a, deltaFingerprint: 'empty' });

  assert.equal((await record(ledger, { ...fresh, deltaFingerprint: 'empty' })).decision, 'pass');
});

test('shares rejections between alternating PR number aliases and no other PR', async (t) => {
  const ledger = await fixture(t);
  await fail(ledger, a, '#42');
  await fail(ledger, b, '42');

  for (const prRef of ['42', '#42']) {
    for (const candidate of [a, b]) {
      await assertDeniedWithoutWrite(ledger, () => record(ledger, candidate, { prRef }), { message: rejection });
    }
  }
  for (const prRef of ['43', '#420', 'work:42']) {
    assert.equal((await record(ledger, a, { prRef })).decision, 'pass');
  }
});

test('accepts a genuine correction and still rejects the failed change after it and after reload', async (t) => {
  const ledger = await fixture(t);
  await fail(ledger, a);
  await fail(ledger, a);

  const corrected = await record(ledger, fresh);
  assert.equal(corrected.decision, 'pass');
  assert.deepEqual(corrected.rejectionHistory, [a]);
  await recordVerdict(ledger, input(b));

  assert.deepEqual((await loadVerdictLedger(ledger)).map(({ rejectionHistory }) => rejectionHistory), [[a]]);
  await assertDeniedWithoutWrite(ledger, () => record(ledger, a), { message: rejection });
});

test('rejects a change that a legacy record failed without rewriting it', async (t) => {
  const ledger = await fixture(t);
  await writeJsonAtomic(ledger, [
    { ...input(a, { prRef: '#42', decision: 'fail', liveEvidence: [] }), recordedAt: '2026-10-01T12:00:00Z' },
  ]);

  await assertDeniedWithoutWrite(ledger, () => record(ledger, a), { message: rejection });
});

test('denies bad candidates and failed authorization without writing', async (t) => {
  const ledger = await fixture(t);
  await fail(ledger, a);
  const authPolicy = { signingKey: 'fixture-secret', requireSignedReceipts: true, authorizedVerifiers: ['verifier'] };

  for (const candidate of [
    { ...fresh, treeSha: '' }, { ...fresh, treeSha: '0'.repeat(40) }, { ...fresh, headSha: 'HEAD' },
    { ...fresh, deltaFingerprint: 'v2:short' },
  ]) {
    await assertDeniedWithoutWrite(ledger, () => record(ledger, candidate), TypeError);
  }
  await assertDeniedWithoutWrite(ledger, () => record(ledger, fresh, { ownerId: 'verifier' }), /independent verifier/i);
  await assertDeniedWithoutWrite(ledger, () => record(ledger, fresh, { verifierId: 'outsider' }, authPolicy), /authorized verifier/i);
  await assertDeniedWithoutWrite(ledger, () => record(ledger, fresh, { signature: '0'.repeat(64) }, authPolicy), /signature/i);
  await assertDeniedWithoutWrite(
    ledger, () => recordStandaloneVerdict(ledger, { ...input(fresh), ...{ rejectionHistory: [] } }, fresh.treeSha), TypeError,
  );

  const signed = await record(ledger, fresh, {}, authPolicy);
  const digest = computeVerdictReceiptDigest(input(fresh));
  assert.equal(signed.receiptDigest, digest);
  assert.equal(signed.signature, signReceiptDigest(digest, authPolicy.signingKey));
});

test('checks rejection history under the ledger lock', async (t) => {
  const ledger = await fixture(t);
  await mkdir(dirname(ledger), { recursive: true });
  const lock = await acquireLock(dirname(ledger), basename(ledger));
  const failed = { ...input(a, { decision: 'fail', liveEvidence: [] }), recordedAt: '2026-10-01T12:00:00Z', rejectionHistory: [a] };
  const denied = assert.rejects(record(ledger, a), { message: rejection });
  try {
    await waitForInProcessLockContention(dirname(ledger), basename(ledger));
    await writeJsonAtomic(ledger, [failed]);
  } finally {
    await releaseLock(lock);
  }

  await denied;
  assert.deepEqual(await loadVerdictLedger(ledger), [failed]);
});

test('keeps both failures when standalone writes race', async (t) => {
  const ledger = await fixture(t);
  await Promise.all([fail(ledger, a), fail(ledger, b)]);

  for (const candidate of [a, b]) {
    await assertDeniedWithoutWrite(ledger, () => record(ledger, candidate), { message: rejection });
  }
});
