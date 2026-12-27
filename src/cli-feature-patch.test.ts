import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { VerdictAuthPolicy, VerdictRecord } from './types.js';
import { copyDirSync } from './core/cache.js';
import { tryCommitAllLooseSync } from './core/git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './core/git-operations.test.fixture.js';
import { withAmbientEnv } from './core/signing-env.js';
import {
  computeDeltaFingerprint, computeGitPatchId, computeVerdictReceiptDigest, signReceiptDigest,
} from './core/verdict-ledger.js';
import { assertReviewedFeaturePatch, type ReviewedFeaturePatch } from './cli-feature-patch.js';
import type { VerifierCredentials } from './cli-feature-reviewer.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

const signingKey = 'synthetic-verifier-signing-key';
const credentials: VerifierCredentials = { signingKey, roster: ['reviewer'] };

interface FeaturePatchTemplate {
  readonly repoDir: string;
  readonly commonBase: string;
  readonly actualBase: string;
  readonly headSha: string;
  readonly trunkSha: string;
}

const featurePatchTemplates = new Map<boolean, FeaturePatchTemplate>();

function gitInProcess(cwd: string, ...args: string[]): string {
  const fast = tryExecGitSyncInProcess(cwd, args, isolatedGitEnv);
  assert.notEqual(fast, undefined, `expected in-process git for ${args.join(' ')}`);
  return (fast ?? '').trim();
}

function commitLoose(cwd: string, message: string, allowEmpty = false): string {
  const sha = withAmbientEnv(isolatedGitEnv, () =>
    tryCommitAllLooseSync(cwd, { message, allowEmpty }));
  assert.ok(sha !== undefined);
  return sha;
}

function getFeaturePatchTemplate(emptyCommonCommit: boolean): FeaturePatchTemplate {
  const existing = featurePatchTemplates.get(emptyCommonCommit);
  if (existing !== undefined) return existing;
  const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-feature-patch-tpl-')));
  process.once('exit', () => {
    try { rmSync(tplRoot, { recursive: true, force: true }); } catch {}
  });
  const repoDir = join(tplRoot, 'repo');
  mkdirSync(repoDir);
  gitInProcess(repoDir, 'init', '-q', '-b', 'trunk');
  gitInProcess(repoDir, 'config', 'user.name', 'Feature Patch Test');
  gitInProcess(repoDir, 'config', 'user.email', 'feature-patch@example.test');
  gitInProcess(repoDir, 'config', 'commit.gpgSign', 'false');
  gitInProcess(repoDir, 'config', 'core.hooksPath', '/dev/null');
  writeFileSync(join(repoDir, 'common.txt'), 'same tree\n');
  const commonBase = commitLoose(repoDir, 'fixture');
  const actualBase = emptyCommonCommit
    ? commitLoose(repoDir, 'empty common commit', true)
    : commonBase;
  gitInProcess(repoDir, 'checkout', '-qb', 'feature');
  writeFileSync(join(repoDir, 'feature.txt'), 'feature change\n');
  const headSha = commitLoose(repoDir, 'fixture');
  gitInProcess(repoDir, 'checkout', '-q', 'trunk');
  writeFileSync(join(repoDir, 'trunk.txt'), 'trunk change\n');
  const trunkSha = commitLoose(repoDir, 'fixture');
  const created: FeaturePatchTemplate = { repoDir, commonBase, actualBase, headSha, trunkSha };
  featurePatchTemplates.set(emptyCommonCommit, created);
  return created;
}

function readOnlyFixture(emptyCommonCommit = false) {
  const tpl = getFeaturePatchTemplate(emptyCommonCommit);
  return {
    repoRoot: tpl.repoDir,
    commonBase: tpl.commonBase,
    actualBase: tpl.actualBase,
    headSha: tpl.headSha,
    trunkSha: tpl.trunkSha,
  };
}

async function mutableFixture(t: TestContext, emptyCommonCommit = false) {
  const cache = process.env.SVEGA_CACHE_DIR ?? join(process.env.HOME ?? '.', '.cache', 'svega');
  await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(join(cache, 'feature-patch-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repoRoot = join(directory, 'repo');
  const tpl = getFeaturePatchTemplate(emptyCommonCommit);
  copyDirSync(tpl.repoDir, repoRoot);
  const commit = async (files: Readonly<Record<string, string | null>> = {}) => {
    for (const [path, contents] of Object.entries(files)) {
      const file = join(repoRoot, path);
      if (contents === null) await rm(file);
      else {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, contents);
      }
    }
    return commitLoose(repoRoot, 'fixture');
  };
  return {
    repoRoot,
    git: (...args: string[]) => gitInProcess(repoRoot, ...args),
    commit,
    commonBase: tpl.commonBase,
    actualBase: tpl.actualBase,
    headSha: tpl.headSha,
    trunkSha: tpl.trunkSha,
  };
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
  const patchId = await withAmbientEnv(isolatedGitEnv, () => computeGitPatchId(repoRoot, baseSha, headSha));
  const deltaFingerprint = await withAmbientEnv(isolatedGitEnv, () => computeDeltaFingerprint(repoRoot, baseSha, headSha));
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
  await withAmbientEnv(isolatedGitEnv, () =>
    assertReviewedFeaturePatch({ repoRoot, headSha, trunkSha, record: pair.record, rebasedCount: 0 }, pair.patch, verifierCredentials));
}

test('accepts a signed review at the actual common commit when trunk and head changes are disjoint', async () => {
  const value = readOnlyFixture(true);
  const pair = await signedPatch(value.repoRoot, value.actualBase, value.headSha);
  await review(value.repoRoot, value.headSha, value.trunkSha, pair);
});

test('rejects a re-signed older base with the same tree as the actual merge base', async () => {
  const value = readOnlyFixture(true);
  const pair = await signedPatch(value.repoRoot, value.commonBase, value.headSha);
  await assert.rejects(review(value.repoRoot, value.headSha, value.trunkSha, pair), /actual merge base/);
});

test('rejects a mismatched head even when its tree matches the reviewed head', async (t) => {
  const value = await mutableFixture(t);
  value.git('checkout', '--detach', value.headSha);
  const identicalHead = commitLoose(value.repoRoot, 'same tree different head', true);
  const pair = await signedPatch(value.repoRoot, value.actualBase, value.headSha);
  await assert.rejects(review(value.repoRoot, identicalHead, value.trunkSha, pair), /head/);
});

test('rejects non-object, abbreviated, zero, or unknown refs', async () => {
  const value = readOnlyFixture();
  const pair = await signedPatch(value.repoRoot, value.actualBase, value.headSha);
  for (const headSha of ['', 'HEAD', 'abcd1234', '0'.repeat(40), 'f'.repeat(40)]) {
    await assert.rejects(review(value.repoRoot, headSha, value.trunkSha, pair));
  }
});

test('rejects a changed patch id, policy hash, or delta fingerprint', async () => {
  const value = readOnlyFixture();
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
