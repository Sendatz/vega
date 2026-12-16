import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import type { FeatureRecord, FeatureRequirement } from '../core/feature-receipt.js';
import { publishCandidateReceipt, reloadCandidateReceipt, type CandidateReceiptInput } from './candidate-receipt.js';
import { InvalidStoredEvidence, openReceiptDirectory } from './receipt-files.js';
import { loadRecord, storeObservation } from './receipt-observation.js';

const requirement: FeatureRequirement = { featureId: 'export', driverId: 'cli', expected: 'done', command: 'export' };
const record: FeatureRecord = {
  ...requirement, exitCode: 0, stdoutSha256: '1'.repeat(64), stderrSha256: '2'.repeat(64), observed: 'done', artifacts: [],
};
const input: CandidateReceiptInput = {
  headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), trunkSha: 'c'.repeat(40), candidateTreeSha: 'd'.repeat(40),
  policyDigest: 'e'.repeat(64), ownerId: 'builder', verifierId: 'reviewer', signingKey: 'dummy-key', required: [requirement],
};

async function freshStore(context: TestContext) {
  const parent = resolveCacheRoot();
  await ensureDir(parent);
  const cacheRoot = await mkdtemp(join(parent, 'invalid receipt reload '));
  context.after(() => rm(cacheRoot, { recursive: true, force: true }));
  return openReceiptDirectory({ cacheRoot, headSha: input.headSha });
}

function blobRef(value: string | Uint8Array): string {
  return `blobs/${createHash('sha256').update(value).digest('hex')}`;
}

async function expectInvalid(promise: Promise<unknown>, message: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.equal(error instanceof InvalidStoredEvidence, true);
    assert.equal(error instanceof Error ? error.message : '', message);
    return true;
  });
}

test('reload classifies malformed bundle JSON and shape', async (context) => {
  const store = await freshStore(context);
  for (const raw of ['{', 'null', '[]', '{"observations":[]}', '{"receipt":{},"observations":{}}']) {
    await writeFile(join(store.directory, 'receipt.json'), raw);
    await expectInvalid(reloadCandidateReceipt(store.directory, input), 'Stored receipt is malformed.');
  }
});

test('reload propagates unexpected receipt parsing errors unchanged', async (context) => {
  const store = await freshStore(context);
  await publishCandidateReceipt(store, input, [record]);
  const storedEnvelope = await readFile(join(store.directory, 'receipt.json'), 'utf8');
  const fault = new RangeError('Injected receipt parser failure.');
  const parse = JSON.parse;
  context.mock.method(JSON, 'parse', (...args: Parameters<typeof JSON.parse>): ReturnType<typeof JSON.parse> => {
    const [text, reviver] = args;
    if (text === storedEnvelope) throw fault;
    return parse(text, reviver);
  });

  await assert.rejects(reloadCandidateReceipt(store.directory, input), (error: unknown) => error === fault);
});

test('reload classifies malformed nested baselines and wrong feature identity', async (context) => {
  const store = await freshStore(context);
  await publishCandidateReceipt(store, input, [record]);
  const receiptPath = join(store.directory, 'receipt.json');
  const bundle = JSON.parse(await readFile(receiptPath, 'utf8')) as {
    receipt: unknown;
    observations: Record<string, unknown>[];
  };
  const observation = bundle.observations[0];
  assert.ok(observation);
  observation.before = { ...observation, before: {} };
  await writeFile(receiptPath, JSON.stringify(bundle));
  await expectInvalid(reloadCandidateReceipt(store.directory, input), 'Stored receipt is malformed.');

  delete observation.before;
  observation.featureId = 'other';
  await writeFile(receiptPath, JSON.stringify(bundle));
  await expectInvalid(reloadCandidateReceipt(store.directory, input), 'Stored observation must match exactly one required feature.');
});

test('loadRecord classifies malformed nested baseline identity', async (context) => {
  const store = await freshStore(context);
  const malformed = await storeObservation(store, record);
  await expectInvalid(loadRecord(store.directory, { ...malformed, before: {} }, [requirement]), 'Stored receipt is malformed.');
  await expectInvalid(
    loadRecord(store.directory, { ...malformed, before: { ...malformed, featureId: 'other' } }, [requirement]),
    'Stored receipt is malformed.',
  );
});

test('loadRecord classifies malformed run fields', async (context) => {
  const store = await freshStore(context);
  const raw = await storeObservation(store, record);
  await expectInvalid(loadRecord(store.directory, { ...raw, exitCode: '0' }, [requirement]), 'Stored receipt is malformed.');
  await expectInvalid(loadRecord(store.directory, { ...raw, artifacts: {} }, [requirement]), 'Stored receipt is malformed.');
});

test('loadRecord keeps altered and absent blob diagnostics', async (context) => {
  const store = await freshStore(context);
  const raw = await storeObservation(store, record);
  const absent = blobRef('missing');
  await expectInvalid(loadRecord(store.directory, { ...raw, observed: absent }, [requirement]), `Stored evidence is missing: ${absent}`);
  await writeFile(join(store.directory, blobRef(record.observed)), 'altered');
  const ref = blobRef(record.observed);
  await expectInvalid(loadRecord(store.directory, raw, [requirement]), `Stored evidence bytes were altered: ${ref}`);
});

test('loadRecord propagates operational ENOTDIR and reload reads valid receipts', async (context) => {
  const store = await freshStore(context);
  const raw = await storeObservation(store, record);
  await rm(join(store.directory, 'blobs'), { recursive: true });
  await writeFile(join(store.directory, 'blobs'), 'not a directory');
  const error = await loadRecord(store.directory, raw, [requirement]).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  assert.equal(error instanceof Error && 'code' in error ? error.code : undefined, 'ENOTDIR');
  assert.equal(error instanceof InvalidStoredEvidence, false);

  const valid = await freshStore(context);
  await publishCandidateReceipt(valid, input, [record]);
  assert.deepEqual(await reloadCandidateReceipt(valid.directory, input), {
    reasons: [], receiptPath: join(valid.directory, 'receipt.json'),
  });
});
