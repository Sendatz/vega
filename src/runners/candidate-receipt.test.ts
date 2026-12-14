import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import type { FeatureRecord } from '../core/feature-receipt.js';
import { publishCandidateReceipt, reloadCandidateReceipt, type CandidateReceiptInput } from './candidate-receipt.js';
import { openReceiptDirectory } from './receipt-files.js';

const restore = {
  featureId: 'restore', driverId: 'cli', scenario: 'empty archive',
  command: 'fixture restore', expected: 'archive restored',
};
const list = { featureId: 'list', driverId: 'cli', command: 'fixture list', expected: 'no entries' };
const failureReason = 'archive rejected';
const keyless = {
  headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), trunkSha: 'c'.repeat(40),
  candidateTreeSha: 'd'.repeat(40), policyDigest: 'e'.repeat(64), ownerId: 'builder', verifierId: 'reviewer',
  required: [{ ...restore, bug: { failureReason } }, list],
};
const signingKey = 'dummy-candidate-key';
const input: CandidateReceiptInput = { ...keyless, signingKey };
const outcome = { exitCode: 0, stdoutSha256: '1'.repeat(64), stderrSha256: '2'.repeat(64) };
const priorBytes = Buffer.from([0, 255, 1]);
const currentBytes = Buffer.from([0, 255, 2]);
const restored: FeatureRecord = {
  ...restore, ...outcome, observed: restore.expected, artifacts: [{ path: 'out.bin', bytes: currentBytes }],
  before: {
    ...restore, ...outcome, exitCode: 1, observed: failureReason, failureReason,
    artifacts: [{ path: 'out.bin', bytes: priorBytes }],
  },
};
const listed: FeatureRecord = { ...list, ...outcome, observed: list.expected, artifacts: [] };
const records = [restored, listed];

async function freshStore(context: TestContext) {
  const parent = resolveCacheRoot();
  await ensureDir(parent);
  const cacheRoot = await mkdtemp(join(parent, 'candidate receipt '));
  context.after(() => rm(cacheRoot, { recursive: true, force: true }));
  return openReceiptDirectory({ cacheRoot, headSha: input.headSha });
}

function blobRef(value: string | Uint8Array): string {
  return `blobs/${createHash('sha256').update(value).digest('hex')}`;
}

test('a signed receipt reloads with ordered observations and both sets of artifact bytes', async (context) => {
  const store = await freshStore(context);
  const receiptPath = join(store.directory, 'receipt.json');
  assert.deepEqual(await publishCandidateReceipt(store, input, records), { reasons: [], receiptPath });

  const raw = await readFile(receiptPath, 'utf8');
  for (const value of [signingKey, restore.command, list.command, restore.expected, list.expected, failureReason, store.directory]) {
    assert.equal(raw.includes(value), false, value);
  }
  assert.partialDeepStrictEqual(JSON.parse(raw), {
    observations: [
      {
        featureId: 'restore', artifacts: [{ ref: blobRef(currentBytes) }],
        before: { artifacts: [{ ref: blobRef(priorBytes) }] },
      },
      { featureId: 'list' },
    ],
  });
  for (const bytes of [priorBytes, currentBytes]) {
    assert.deepEqual(await readFile(join(store.directory, blobRef(bytes))), bytes);
  }
  assert.deepEqual(await reloadCandidateReceipt(store.directory, input), { reasons: [], receiptPath });
  assert.equal(await readFile(receiptPath, 'utf8'), raw);
});

test('a failed record or missing signing key prevents all writes', async (context) => {
  const store = await freshStore(context);
  assert.deepEqual(await publishCandidateReceipt(store, input, [restored, { ...listed, exitCode: 1 }]), {
    reasons: ['Feature list did not produce the expected result.'],
  });
  assert.deepEqual(await publishCandidateReceipt(store, keyless, records), {
    reasons: ['Signed evidence is required and no signing key was supplied.'],
  });
  assert.deepEqual(await readdir(store.directory), ['blobs']);
  assert.deepEqual(await readdir(join(store.directory, 'blobs')), []);
});

test('a write failure on the last observation leaves no receipt', async (context) => {
  const store = await freshStore(context);
  await mkdir(join(store.directory, blobRef(listed.observed)));
  await assert.rejects(publishCandidateReceipt(store, input, records), /rename/);
  assert.deepEqual(await readFile(join(store.directory, blobRef(currentBytes))), currentBytes);
  assert.deepEqual(await readdir(store.directory), ['blobs']);
});

test('reload checks both artifact sets without repairing altered bytes', async (context) => {
  const store = await freshStore(context);
  await publishCandidateReceipt(store, input, records);
  for (const bytes of [priorBytes, currentBytes]) {
    const ref = blobRef(bytes);
    const path = join(store.directory, ref);
    await writeFile(path, 'changed');
    await assert.rejects(reloadCandidateReceipt(store.directory, input), {
      message: `Stored evidence bytes were altered: ${ref}`,
    });
    assert.equal(await readFile(path, 'utf8'), 'changed');
    await writeFile(path, bytes);
  }
});

test('reload uses current policy, scenario, command and signing key', async (context) => {
  const store = await freshStore(context);
  await publishCandidateReceipt(store, input, records);
  const reload = (change: Partial<CandidateReceiptInput>) => reloadCandidateReceipt(store.directory, { ...input, ...change });
  assert.deepEqual(await reload({ policyDigest: 'f'.repeat(64) }), {
    reasons: ['Receipt policyDigest differs from the reviewed revision.'],
  });
  assert.deepEqual(await reload({ signingKey: 'different-dummy-key' }), {
    reasons: ['Review proof rejected: signature-invalid.'],
  });
  assert.deepEqual(await reloadCandidateReceipt(store.directory, keyless), {
    reasons: ['Signed evidence is required and no signing key was supplied.'],
  });
  const changed = { ...restore, bug: { failureReason }, command: 'fixture other' };
  assert.deepEqual(await reload({ required: [changed, list] }), {
    reasons: ['Receipt observations differ from the independent records.'],
  });
  await assert.rejects(reload({ required: [{ ...changed, scenario: 'other' }, list] }), {
    message: 'Stored observation must match exactly one required feature.',
  });
});

test('reload distinguishes missing evidence from malformed JSON and envelopes', async (context) => {
  const { directory } = await freshStore(context);
  await assert.rejects(reloadCandidateReceipt(directory, input), { message: 'Stored evidence is missing: receipt.json' });
  assert.deepEqual(await readdir(directory), ['blobs']);
  for (const raw of ['{', 'null', '[]', '{"observations":[]}', '{"receipt":{},"observations":{}}']) {
    await writeFile(join(directory, 'receipt.json'), raw);
    await assert.rejects(reloadCandidateReceipt(directory, input), { message: 'Stored receipt is malformed.' });
  }
});
