import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  computeBaselineObservationCacheKey,
  computePortableTestBudgetPolicyDigest,
  computeTestBudgetReceiptDigest,
  createTestBudgetReceipt,
  readCachedBaselineObservation,
  readStoredTestBudgetReceipt,
  testBudgetBaselineCachePath,
  testBudgetReceiptFilePath,
  verifyTestBudgetReceipt,
  writeCachedBaselineObservation,
  writeStoredTestBudgetReceipt,
} from './test-budget-receipt.js';
import { buildTestInventorySnapshot } from './test-inventory.js';
import { computeVerdictReceiptDigest } from './verdict-ledger.js';
import type { ResolvedPolicySet, VerdictRecord } from '../types.js';

const OID_A = '1'.repeat(40);
const OID_B = '2'.repeat(40);
const OID_C = '3'.repeat(40);
const OID_T = '4'.repeat(40);
const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const SIGNING_KEY = 'super-secret-budget-verifier-key';

function samplePolicy(packDir: string, maxCases = 64, command = 'node --test'): Pick<ResolvedPolicySet, 'policyPreset' | 'testBudget' | 'tests'> {
  return {
    policyPreset: 'standard',
    testBudget: {
      version: 1,
      enforce: 'locked',
      origins: [{ packId: 'org-pack', scope: 'org', source: packDir, packDir }],
      modes: {
        unit: {
          adapter: 'node-test',
          existingCases: 'capped',
          require: {
            cases: 'observed',
            spawnAttempts: 'observed',
            realTimerRequests: 'observed',
          },
          unit: {
            cases: maxCases,
            sourceBytes: 131_072,
            spawnAttempts: 0,
            realTimerRequests: 0,
          },
          origins: [{ packId: 'org-pack', scope: 'org', source: packDir, packDir }],
          locked: true,
        },
      },
    },
    tests: {
      unit: {
        command,
        origin: { packId: 'repo-pack', scope: 'project', source: packDir, packDir },
      },
    },
  };
}

test('computePortableTestBudgetPolicyDigest ignores host packDir paths and changes on semantic policy edits', () => {
  const hostA = computePortableTestBudgetPolicyDigest(samplePolicy('/opt/ci-runner-a/packs/org'));
  const hostB = computePortableTestBudgetPolicyDigest(samplePolicy('/var/lib/runner-b/packs/org'));
  assert.equal(hostA, hostB);

  const tighterCases = computePortableTestBudgetPolicyDigest(samplePolicy('/opt/ci-runner-a/packs/org', 32));
  const differentCommand = computePortableTestBudgetPolicyDigest(samplePolicy('/opt/ci-runner-a/packs/org', 64, 'node --test --test-reporter=spec'));
  assert.notEqual(hostA, tighterCases);
  assert.notEqual(hostA, differentCommand);
});

test('createTestBudgetReceipt excludes wall-clock issuedAt from receiptDigest and verifies signatures and coverage', () => {
  const first = createTestBudgetReceipt({
    policyDigest: DIGEST_A,
    baseSha: OID_A,
    headSha: OID_B,
    trunkSha: OID_C,
    candidateTreeSha: OID_T,
    ownerId: 'Builder',
    verifierId: 'Reviewer',
    issuedAt: '2026-12-18T00:00:00.000Z',
    signingKey: SIGNING_KEY,
    modes: {
      unit: {
        adapter: 'node-test',
        coverage: 'observed',
        scope: 'candidate',
        evidenceDigest: DIGEST_B,
        decision: 'pass',
        totalUnits: 12,
        totalCases: 48,
      },
    },
  });

  const second = createTestBudgetReceipt({
    policyDigest: DIGEST_A,
    baseSha: OID_A,
    headSha: OID_B,
    trunkSha: OID_C,
    candidateTreeSha: OID_T,
    ownerId: 'Builder',
    verifierId: 'Reviewer',
    issuedAt: '2026-12-19T12:34:56.789Z',
    signingKey: SIGNING_KEY,
    modes: {
      unit: {
        adapter: 'node-test',
        coverage: 'observed',
        scope: 'candidate',
        evidenceDigest: DIGEST_B,
        decision: 'pass',
        totalUnits: 12,
        totalCases: 48,
      },
    },
  });

  assert.equal(first.receiptDigest, second.receiptDigest);
  assert.equal(first.signature, second.signature);
  assert.equal(first.receiptDigest, computeTestBudgetReceiptDigest(first));

  assert.throws(
    () => createTestBudgetReceipt({
      ...first,
      ownerId: 'reviewer',
      verifierId: 'Reviewer',
    }),
    /distinct non-empty ownerId and verifierId/,
  );

  const ok = verifyTestBudgetReceipt(first, {
    baseSha: OID_A,
    headSha: OID_B,
    trunkSha: OID_C,
    candidateTreeSha: OID_T,
    policyDigest: DIGEST_A,
    ownerId: 'Builder',
    verifierId: 'Reviewer',
    signingKey: SIGNING_KEY,
    requireSignature: true,
    requiredModes: {
      unit: {
        adapter: 'node-test',
        require: { spawnAttempts: 'observed' },
      },
    },
  });
  assert.equal(ok.valid, true);

  const wrongKey = verifyTestBudgetReceipt(first, {
    baseSha: OID_A,
    headSha: OID_B,
    trunkSha: OID_C,
    candidateTreeSha: OID_T,
    policyDigest: DIGEST_A,
    signingKey: 'wrong-key',
    requireSignature: true,
    requiredModes: {},
  });
  assert.equal(wrongKey.valid, false);
  if (!wrongKey.valid) assert.equal(wrongKey.failure, 'invalid-signature');

  const driftedTrunk = verifyTestBudgetReceipt(first, {
    baseSha: OID_A,
    headSha: OID_B,
    trunkSha: '9'.repeat(40),
    candidateTreeSha: OID_T,
    policyDigest: DIGEST_A,
    signingKey: SIGNING_KEY,
    requiredModes: {},
  });
  assert.equal(driftedTrunk.valid, false);
  if (!driftedTrunk.valid) assert.equal(driftedTrunk.failure, 'revision-mismatch');

  const insufficientCoverage = verifyTestBudgetReceipt(first, {
    baseSha: OID_A,
    headSha: OID_B,
    trunkSha: OID_C,
    candidateTreeSha: OID_T,
    policyDigest: DIGEST_A,
    signingKey: SIGNING_KEY,
    requiredModes: {
      unit: {
        adapter: 'node-test',
        require: { spawnAttempts: 'enforced' },
      },
    },
  });
  assert.equal(insufficientCoverage.valid, false);
  if (!insufficientCoverage.valid) assert.equal(insufficientCoverage.failure, 'coverage-insufficient');

  const adapterMismatch = verifyTestBudgetReceipt(first, {
    baseSha: OID_A,
    headSha: OID_B,
    trunkSha: OID_C,
    candidateTreeSha: OID_T,
    policyDigest: DIGEST_A,
    signingKey: SIGNING_KEY,
    requiredModes: {
      unit: {
        adapter: 'vitest',
      },
    },
  });
  assert.equal(adapterMismatch.valid, false);
  if (!adapterMismatch.valid) assert.equal(adapterMismatch.failure, 'adapter-mismatch');
});

test('external cache stores and validates receipts and baseline observations while rejecting symlinks', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'svega-budget-receipt-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cacheRoot = join(root, 'cache');
  await mkdir(cacheRoot);

  const receipt = createTestBudgetReceipt({
    policyDigest: DIGEST_A,
    baseSha: OID_A,
    headSha: OID_B,
    trunkSha: OID_C,
    candidateTreeSha: OID_T,
    ownerId: 'Owner',
    verifierId: 'Verifier',
    signingKey: SIGNING_KEY,
    modes: {
      unit: {
        adapter: 'node-test',
        coverage: 'enforced',
        scope: 'candidate',
        evidenceDigest: DIGEST_B,
        decision: 'pass',
        totalUnits: 1,
        totalCases: 2,
      },
    },
  });

  const writtenPath = await writeStoredTestBudgetReceipt(cacheRoot, receipt);
  assert.equal(writtenPath, testBudgetReceiptFilePath(cacheRoot, OID_B, OID_T));
  const reloaded = await readStoredTestBudgetReceipt(cacheRoot, OID_B, OID_T);
  assert.deepEqual(reloaded, receipt);

  const outsideFile = join(root, 'forged.json');
  await writeFile(outsideFile, JSON.stringify(receipt));
  await rm(writtenPath);
  await symlink(outsideFile, writtenPath);
  assert.equal(await readStoredTestBudgetReceipt(cacheRoot, OID_B, OID_T), undefined);

  const cacheKey = computeBaselineObservationCacheKey({
    treeSha: OID_T,
    mode: 'unit',
    command: 'node --test',
    nodeVersion: process.version,
  });
  const inventory = buildTestInventorySnapshot([
    { path: 'src/math.test.ts', family: 'js-ts', blobOid: OID_A, sourceBytes: 120 },
  ], false);
  const baselineEntry = {
    version: 1 as const,
    treeSha: OID_T,
    mode: 'unit',
    adapter: 'node-test' as const,
    inventory,
    totalCases: 3,
    observation: {
      units: [{
        path: 'src/math.test.ts',
        blobOid: OID_A,
        metrics: {
          cases: { kind: 'known' as const, assurance: 'observed' as const, value: 3, boundary: 'node-test-reporter-v1' },
          sourceBytes: { kind: 'known' as const, assurance: 'observed' as const, value: 120, boundary: 'git-blob-bytes' },
        },
      }],
      suiteMetrics: {
        units: { kind: 'known' as const, assurance: 'observed' as const, value: 1, boundary: 'inventory-file-count' },
        cases: { kind: 'known' as const, assurance: 'observed' as const, value: 3, boundary: 'node-test-reporter-v1' },
        sourceBytes: { kind: 'known' as const, assurance: 'observed' as const, value: 120, boundary: 'git-blob-bytes' },
      },
      provisional: false,
    },
  };
  await writeCachedBaselineObservation(cacheRoot, cacheKey, baselineEntry);
  const cached = await readCachedBaselineObservation(cacheRoot, cacheKey, OID_T, 'unit');
  assert.deepEqual(cached, baselineEntry);
  assert.equal(await readCachedBaselineObservation(cacheRoot, cacheKey, OID_A, 'unit'), undefined);

  await writeFile(testBudgetBaselineCachePath(cacheRoot, cacheKey), '{corrupt');
  assert.equal(await readCachedBaselineObservation(cacheRoot, cacheKey, OID_T, 'unit'), undefined);
});

test('an optional recoveryDigest is validated and signed without changing ordinary receipts or manual verification', () => {
  const input = {
    policyDigest: DIGEST_A, baseSha: OID_A, headSha: OID_B, trunkSha: OID_C, candidateTreeSha: OID_T,
    ownerId: 'Builder', verifierId: 'Reviewer', signingKey: SIGNING_KEY, modes: {},
  };
  const failure = (value: unknown) => {
    const result = verifyTestBudgetReceipt(value, { ...input, requireSignature: true, requiredModes: {} });
    return result.valid ? undefined : result.failure;
  };
  const ordinary = createTestBudgetReceipt(input);
  const bound = createTestBudgetReceipt({ ...input, recoveryDigest: DIGEST_B });
  assert.equal(Object.hasOwn(ordinary, 'recoveryDigest'), false);
  assert.notEqual(bound.receiptDigest, ordinary.receiptDigest);
  assert.deepEqual([failure(ordinary), failure(bound)], [undefined, undefined]);
  for (const [receipt, recoveryDigest] of [[ordinary, DIGEST_B], [bound, DIGEST_A], [bound, undefined]] as const) {
    assert.equal(failure({ ...receipt, recoveryDigest }), 'digest-mismatch');
  }
  for (const recoveryDigest of [null, 7, '', 'B'.repeat(64), 'b'.repeat(63)]) {
    assert.equal(failure({ ...bound, recoveryDigest }), 'malformed-receipt');
  }
  assert.throws(() => createTestBudgetReceipt({ ...input, recoveryDigest: 'b'.repeat(63) }), /SHA-256 recoveryDigest/);
});

test('computeVerdictReceiptDigest preserves legacy digest when testBudgetDigest is absent and binds it when present', () => {
  const baseVerdict: Omit<VerdictRecord, 'recordedAt'> = {
    prRef: '42',
    baseSha: OID_A,
    headSha: OID_B,
    patchId: OID_C,
    deltaFingerprint: `v2:${DIGEST_A}`,
    policyHash: DIGEST_B,
    ownerId: 'Owner',
    verifierId: 'Reviewer',
    decision: 'pass',
    summary: 'Clean change',
    liveEvidence: ['npm test passed'],
    gateSummary: 'tsc:pass, test:unit:pass',
    gateLoosening: [],
  };

  const withoutBudget = computeVerdictReceiptDigest(baseVerdict);
  const withBudgetA = computeVerdictReceiptDigest({ ...baseVerdict, testBudgetDigest: DIGEST_A });
  const withBudgetB = computeVerdictReceiptDigest({ ...baseVerdict, testBudgetDigest: DIGEST_B });
  assert.notEqual(withoutBudget, withBudgetA);
  assert.notEqual(withBudgetA, withBudgetB);
});
