import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import type { FeatureRecord, FeatureRequirement } from '../core/feature-receipt.js';
import { openReceiptDirectory, writeBlob } from './receipt-files.js';
import { loadRecord, storeObservation } from './receipt-observation.js';

async function freshStore(context: TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'receipt observation '));
  context.after(() => rm(root, { recursive: true, force: true }));
  return openReceiptDirectory({ cacheRoot: root, headSha: 'a'.repeat(40) });
}

function ref(data: string | Uint8Array): string {
  return `blobs/${createHash('sha256').update(data).digest('hex')}`;
}

const identity = { featureId: 'export', driverId: 'cli' };
const requirement: FeatureRequirement = { ...identity, expected: 'null', command: 'export data' };
const result = { exitCode: 0, stdoutSha256: '1'.repeat(64), stderrSha256: '2'.repeat(64) };
const record: FeatureRecord = { ...requirement, ...result, observed: 'null', artifacts: [] };
const scenario = 'empty table';
const binary = Buffer.from([0, 255, 128, 13, 10]);
const before = {
  ...record, scenario, observed: '"空です"', failureReason: '"空です"', exitCode: 7,
  stdoutSha256: '3'.repeat(64), stderrSha256: '4'.repeat(64),
  artifacts: [{ path: 'first.bin', bytes: binary }],
};

test('null text round trips without a scenario, artifacts or inline policy', async (context) => {
  const store = await freshStore(context);
  const stored = await storeObservation(store, record);
  assert.deepEqual(stored, { ...identity, ...result, observed: ref('null'), artifacts: [] });

  const raw: unknown = JSON.parse(JSON.stringify(stored));
  assert.deepEqual(await loadRecord(store.directory, raw, [{ ...requirement, scenario }, requirement]), record);
});

test('a named observation and its baseline preserve Unicode, order and repeated binary bytes', async (context) => {
  const store = await freshStore(context);
  const observed = '{"label":"雪 ❄️"}';
  const current = { ...requirement, scenario, expected: observed, bug: { failureReason: before.observed } };
  const prior = { ...before, expected: observed };
  const after = {
    ...record, scenario, expected: observed, observed, before: prior,
    artifacts: [
      { path: 'z.bin', bytes: binary },
      { path: '表.txt', bytes: Buffer.from(observed) },
      { path: 'a.bin', bytes: binary },
    ],
  };
  const stored = await storeObservation(store, after);
  assert.deepEqual(stored, {
    ...identity, scenario, ...result, observed: ref(observed),
    artifacts: [
      { path: 'z.bin', ref: ref(binary) }, { path: '表.txt', ref: ref(observed) }, { path: 'a.bin', ref: ref(binary) },
    ],
    before: {
      ...identity, scenario, exitCode: 7, stdoutSha256: '3'.repeat(64), stderrSha256: '4'.repeat(64),
      observed: ref('"空です"'), artifacts: [{ path: 'first.bin', ref: ref(binary) }],
    },
  });
  const raw: unknown = JSON.parse(JSON.stringify(stored));
  assert.deepEqual(await loadRecord(store.directory, raw, [requirement, current]), after);
});

test('both runs take current policy fields and the failure reason comes from the actual baseline', async (context) => {
  const store = await freshStore(context);
  const after = { ...record, scenario, exitCode: 2 };
  const stored = await storeObservation(store, { ...after, before });
  const changed = { command: 'export latest', expected: 'true' };
  const current = { ...identity, scenario, ...changed, bug: { failureReason: 'policy reason' } };
  assert.ok('before' in stored && typeof stored.before === 'object' && stored.before !== null);
  const stale = { expected: 'cached', command: 'cached command' };
  const raw = { ...stored, ...stale, before: { ...stored.before, ...stale, failureReason: 'cached reason' } };
  assert.deepEqual(await loadRecord(store.directory, raw, [current]), {
    ...after, ...changed, before: { ...before, ...changed, failureReason: before.observed },
  });
});

test('reload requires exactly one match for feature, driver and optional scenario', async (context) => {
  const store = await freshStore(context);
  const raw = await storeObservation(store, record);
  for (const required of [
    [], [{ ...requirement, featureId: 'other' }], [{ ...requirement, driverId: 'other' }], [{ ...requirement, scenario }],
    [requirement, requirement], [requirement, { ...requirement, command: 'other' }],
  ]) {
    await assert.rejects(loadRecord(store.directory, raw, required));
  }
});

test('neither direction accepts a nested baseline or one belonging to another identity', async (context) => {
  const store = await freshStore(context);
  const after = { ...record, scenario };
  const raw = await storeObservation(store, after);
  const current = { ...requirement, scenario };
  for (const change of [{ featureId: 'other' }, { driverId: 'other' }, { scenario: 'other' }]) {
    await assert.rejects(storeObservation(store, { ...after, before: { ...before, ...change } }));
    const mismatched = { ...raw, before: { ...raw, ...change } };
    await assert.rejects(loadRecord(store.directory, mismatched, [current, { ...current, ...change }]));
  }
  const chain = { ...before, before };
  await assert.rejects(storeObservation(store, { ...after, before: chain }));
  await assert.rejects(loadRecord(store.directory, { ...raw, before: { ...raw, before: raw } }, [current]));
});

test('each run rejects incomplete, ill-typed or malformed fields', async (context) => {
  const store = await freshStore(context);
  const raw = await storeObservation(store, record);
  const artifact = { path: 'a.bin', ref: ref('null') };
  for (const invalid of [
    null, false, [], {},
    ...Object.keys(raw).map((key) => Object.fromEntries(Object.entries(raw).filter(([name]) => name !== key))),
    ...[
      { scenario: null }, { exitCode: '0' }, { exitCode: 0.5 }, { exitCode: NaN },
      { stdoutSha256: '0'.repeat(63) }, { stderrSha256: 'F'.repeat(64) }, { observed: null }, { observed: 'null' },
      { artifacts: {} }, { artifacts: [null] }, { artifacts: [{ path: 'a.bin' }] },
      { artifacts: [{ ...artifact, path: 1 }] }, { artifacts: [{ ...artifact, ref: 'bad' }] },
    ].map((change) => ({ ...raw, ...change })),
  ]) {
    await assert.rejects(loadRecord(store.directory, invalid, [requirement]));
    await assert.rejects(loadRecord(store.directory, { ...raw, before: invalid }, [requirement]));
  }
});

test('missing, altered or undecodable blobs cannot supply an observation', async (context) => {
  const store = await freshStore(context);
  const raw = await storeObservation(store, record);
  const absent = ref('missing');
  const invalid = await writeBlob(store, binary);
  await assert.rejects(loadRecord(store.directory, { ...raw, observed: absent }, [requirement]), /missing/);
  await assert.rejects(loadRecord(store.directory, { ...raw, observed: invalid }, [requirement]), /UTF-8/);

  const withArtifact = { ...raw, artifacts: [{ path: 'a.bin', ref: absent }] };
  await assert.rejects(loadRecord(store.directory, withArtifact, [requirement]), /missing/);
  await writeFile(join(store.directory, absent), 'changed');
  await assert.rejects(loadRecord(store.directory, withArtifact, [requirement]), /altered/);
});
