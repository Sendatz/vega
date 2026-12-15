import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { GateLooseningFinding, VerdictAuthPolicy, VerdictRecord } from './types.js';
import { execGit } from './core/git.js';
import {
  computeCountersignReceiptDigest, computeDeltaFingerprint, computeGitPatchId, computeVerdictReceiptDigest,
  signReceiptDigest,
} from './core/verdict-ledger.js';
import { assertReviewedFeaturePatch, type ReviewedFeaturePatch } from './cli-feature-patch.js';
import type { VerifierCredentials } from './cli-feature-reviewer.js';

const signingKey = 'synthetic-verifier-signing-key';
const rootSigningKey = 'synthetic-root-signing-key';
const credentials: VerifierCredentials = { signingKey, roster: ['reviewer'] };

async function fixture(t: TestContext, emptyCommonCommit = false) {
  const cache = process.env.SVEGA_CACHE_DIR ?? join(process.env.HOME ?? '.', '.cache', 'svega');
  await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(join(cache, 'feature-patch-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repoRoot = join(directory, 'repo');
  await mkdir(repoRoot);
  const git = (...args: string[]) => execGit(repoRoot, args);
  await git('init', '-b', 'trunk');
  await git('config', 'user.name', 'Feature Patch Test');
  await git('config', 'user.email', 'feature-patch@example.test');
  await git('config', 'commit.gpgSign', 'false');
  await git('config', 'core.hooksPath', join(directory, 'no-hooks'));
  const commit = async (files: Readonly<Record<string, string | null>> = {}) => {
    for (const [path, contents] of Object.entries(files)) {
      const file = join(repoRoot, path);
      if (contents === null) await rm(file);
      else {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, contents);
      }
    }
    await git('add', '-A');
    await git('commit', '-m', 'fixture');
    return (await git('rev-parse', 'HEAD')).trim();
  };
  const commonBase = await commit({ 'common.txt': 'same tree\n' });
  if (emptyCommonCommit) {
    await git('commit', '--allow-empty', '-m', 'empty common commit');
  }
  const actualBase = (await git('rev-parse', 'HEAD')).trim();
  await git('checkout', '-b', 'feature');
  const headSha = await commit({ 'feature.txt': 'feature change\n' });
  await git('checkout', 'trunk');
  const trunkSha = await commit({ 'trunk.txt': 'trunk change\n' });
  return { repoRoot, git, commit, commonBase, actualBase, headSha, trunkSha };
}

function omitReceipt(record: VerdictRecord): VerdictRecord {
  const { signature: _signature, receiptDigest: _receiptDigest, ...unsigned } = record;
  return unsigned;
}

function authPolicy(overrides: VerdictAuthPolicy = {}): VerdictAuthPolicy {
  return { requireSignedReceipts: true, ...overrides };
}

async function signedPatch(repoRoot: string, baseSha: string, headSha: string, overrides: {
  readonly record?: Partial<VerdictRecord>;
  readonly patch?: Partial<ReviewedFeaturePatch>;
  readonly policy?: VerdictAuthPolicy;
  readonly key?: string;
} = {}) {
  const patchId = await computeGitPatchId(repoRoot, baseSha, headSha);
  const deltaFingerprint = await computeDeltaFingerprint(repoRoot, baseSha, headSha);
  const record: VerdictRecord = {
    prRef: '#596', headSha, baseSha, patchId, deltaFingerprint, policyHash: 'policy-v1', ownerId: 'author',
    verifierId: 'reviewer', decision: 'pass', summary: 'Reviewed patch', liveEvidence: ['synthetic-evidence'],
    gateSummary: 'Checks passed', gateLoosening: [], recordedAt: '2026-12-15T00:00:00.000Z',
    ...overrides.record,
  };
  const receiptDigest = computeVerdictReceiptDigest(record);
  const signedRecord: VerdictRecord = {
    ...record, receiptDigest, signature: signReceiptDigest(receiptDigest, overrides.key ?? signingKey),
  };
  return {
    record: signedRecord,
    patch: {
      baseSha, headSha, patchId, deltaFingerprint, policyHash: 'policy-v1', gateLoosening: [],
      authPolicy: overrides.policy ?? authPolicy(),
      ...overrides.patch,
    } satisfies ReviewedFeaturePatch,
  };
}

async function review(repoRoot: string, headSha: string, trunkSha: string, pair: {
  readonly record: VerdictRecord;
  readonly patch: ReviewedFeaturePatch;
}, verifierCredentials = credentials): Promise<void> {
  await assertReviewedFeaturePatch({ repoRoot, headSha, trunkSha, record: pair.record, rebasedCount: 0 }, pair.patch, verifierCredentials);
}

test('accepts a signed review at the actual common commit when trunk and head changes are disjoint', async (t) => {
  const value = await fixture(t, true);
  const pair = await signedPatch(value.repoRoot, value.actualBase, value.headSha);
  await review(value.repoRoot, value.headSha, value.trunkSha, pair);
});

test('rejects a re-signed older base with the same tree as the actual merge base', async (t) => {
  const value = await fixture(t, true);
  const pair = await signedPatch(value.repoRoot, value.commonBase, value.headSha);
  await assert.rejects(review(value.repoRoot, value.headSha, value.trunkSha, pair), /actual merge base/);
});

test('rejects a mismatched head even when its tree matches the reviewed head', async (t) => {
  const value = await fixture(t);
  await value.git('checkout', '--detach', value.headSha);
  await value.git('commit', '--allow-empty', '-m', 'same tree different head');
  const identicalHead = (await value.git('rev-parse', 'HEAD')).trim();
  const pair = await signedPatch(value.repoRoot, value.actualBase, value.headSha);
  await assert.rejects(review(value.repoRoot, identicalHead, value.trunkSha, pair), /head/);
});

test('rejects non-object, abbreviated, zero, or unknown refs', async (t) => {
  const value = await fixture(t);
  const pair = await signedPatch(value.repoRoot, value.actualBase, value.headSha);
  for (const headSha of ['', 'HEAD', 'abcd1234', '0'.repeat(40), 'f'.repeat(40)]) {
    await assert.rejects(review(value.repoRoot, headSha, value.trunkSha, pair));
  }
});

test('rejects a changed patch id, policy hash, or delta fingerprint', async (t) => {
  const value = await fixture(t);
  const pair = await signedPatch(value.repoRoot, value.actualBase, value.headSha);
  await assert.rejects(review(value.repoRoot, value.headSha, value.trunkSha, {
    ...pair, patch: { ...pair.patch, patchId: 'changed-patch' },
  }));
  await assert.rejects(review(value.repoRoot, value.headSha, value.trunkSha, {
    ...pair, patch: { ...pair.patch, policyHash: 'changed-policy' },
  }));
  await assert.rejects(review(value.repoRoot, value.headSha, value.trunkSha, {
    ...pair, patch: { ...pair.patch, deltaFingerprint: 'changed-delta' },
  }));
});

test('rejects an invalid signature, including when auth policy allows unsigned receipts', async (t) => {
  const value = await fixture(t);
  const pair = await signedPatch(value.repoRoot, value.actualBase, value.headSha);
  await assert.rejects(review(value.repoRoot, value.headSha, value.trunkSha, {
    ...pair, record: { ...pair.record, signature: '0'.repeat(64) },
  }));
  const unsigned = await signedPatch(value.repoRoot, value.actualBase, value.headSha, {
    policy: {},
  });
  await assert.rejects(review(value.repoRoot, value.headSha, value.trunkSha, {
    ...unsigned, record: omitReceipt(unsigned.record),
  }));
});

test('requires the credential roster to authorize the signed verifier', async (t) => {
  const value = await fixture(t);
  const pair = await signedPatch(value.repoRoot, value.actualBase, value.headSha);
  await assert.rejects(review(value.repoRoot, value.headSha, value.trunkSha, pair, {
    signingKey, roster: ['another-reviewer'],
  }));
});

test('requires a valid Root countersign for gate loosening', async (t) => {
  const value = await fixture(t);
  const finding: GateLooseningFinding = { kind: 'deleted-test', file: 'checks.test.ts', detail: 'removed test' };
  const policy = authPolicy({ rootSigningKey, authorizedRoots: ['root'] });
  const unsigned = await signedPatch(value.repoRoot, value.actualBase, value.headSha, {
    patch: { gateLoosening: [finding] }, policy,
  });
  await assert.rejects(review(value.repoRoot, value.headSha, value.trunkSha, {
    ...unsigned, record: { ...unsigned.record, gateLoosening: [finding] },
  }));
  const countersignedRecord: VerdictRecord = {
    ...unsigned.record,
    gateLoosening: [finding],
    countersign: {
      prRef: unsigned.record.prRef, baseSha: unsigned.record.baseSha, headSha: unsigned.record.headSha,
      patchId: unsigned.record.patchId,
      ...(unsigned.record.deltaFingerprint === undefined ? {} : { deltaFingerprint: unsigned.record.deltaFingerprint }),
      signedBy: 'root', signedAt: '2026-12-15T00:00:00.000Z', reason: 'Reviewed loosening',
      verifierProofRef: 'synthetic-root-proof',
    },
  };
  const countersign = countersignedRecord.countersign;
  assert.ok(countersign);
  const countersignDigest = computeCountersignReceiptDigest(countersign);
  const withCountersign: VerdictRecord = {
    ...countersignedRecord,
    countersign: {
      ...countersign, receiptDigest: countersignDigest,
      signature: signReceiptDigest(countersignDigest, rootSigningKey),
    },
  };
  const reviewDigest = computeVerdictReceiptDigest(withCountersign);
  const properlySigned: VerdictRecord = {
    ...withCountersign, receiptDigest: reviewDigest, signature: signReceiptDigest(reviewDigest, signingKey),
  };
  await review(value.repoRoot, value.headSha, value.trunkSha, {
    patch: unsigned.patch, record: properlySigned,
  });
});

test('rejects overlapping trunk changes', async (t) => {
  const value = await fixture(t);
  await value.git('checkout', 'trunk');
  const trunkSha = await value.commit({ 'feature.txt': 'trunk edit\n' });
  const pair = await signedPatch(value.repoRoot, value.actualBase, value.headSha);
  await assert.rejects(review(value.repoRoot, value.headSha, trunkSha, pair), /rebase-required/);
});

test('rejects mismatches between patch, input, and signed record', async (t) => {
  const value = await fixture(t);
  const pair = await signedPatch(value.repoRoot, value.actualBase, value.headSha);
  await assert.rejects(review(value.repoRoot, value.headSha, value.trunkSha, {
    ...pair, record: { ...pair.record, headSha: value.trunkSha },
  }));
  await assert.rejects(review(value.repoRoot, value.headSha, value.trunkSha, {
    ...pair, patch: { ...pair.patch, headSha: value.trunkSha },
  }));
});
