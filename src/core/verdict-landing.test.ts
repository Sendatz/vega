import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { TrunkImpactVerdict, VerdictRecord } from '../types.js';
import { copyDirSync, resolveCachePaths, resolveCacheRoot } from './cache.js';
import { execGit, tryCommitAllLooseSync, tryResolveLooseCommit } from './git.js';
import {
  assessLandingRiskFromDiff, evaluateTrunkImpact, executeSafeLanding, formatLandingReportText, type LandingExecutor,
} from './landing.js';
import {
  attachCountersign, checkVerdictValidity, computeDeltaFingerprint, computeGitPatchId, defaultVerdictLedgerPath,
  detectGateLoosening, loadVerdictLedger, recordVerdict, saveVerdictLedger, signReceiptDigest,
} from './verdict-ledger.js';
import { isLandingPrView, isLandingRepoView } from './landing-view.test.fixture.js';
import { requiredCiFixture } from './required-ci.test.fixture.js';

let cachedVerdictRepoTemplate: string | undefined;

function ensureVerdictRepoTemplate(): string {
  if (cachedVerdictRepoTemplate === undefined) {
    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-verdict-tpl-')));
    process.once('exit', () => {
      try {
        rmSync(tplRoot, { recursive: true, force: true });
      } catch {}
    });
    const tplRepo = join(tplRoot, 'repo');
    mkdirSync(tplRepo);
    const gitEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1',
    };
    execFileSync('git', ['init', '--template=', '-qb', 'main'], { cwd: tplRepo, env: gitEnv });
    execFileSync('git', ['config', 'user.name', 'Verdict Test'], { cwd: tplRepo, env: gitEnv });
    execFileSync('git', ['config', 'user.email', 'verdict@example.test'], { cwd: tplRepo, env: gitEnv });
    execFileSync('git', ['config', 'commit.gpgSign', 'false'], { cwd: tplRepo, env: gitEnv });
    execFileSync('git', ['config', 'core.hooksPath', '/dev/null'], { cwd: tplRepo, env: gitEnv });
    cachedVerdictRepoTemplate = tplRepo;
  }
  return cachedVerdictRepoTemplate;
}

async function fixture(t: TestContext) {
  const cache = resolveCacheRoot();
  await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(join(cache, 'verdict-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repo = join(directory, 'repo');
  copyDirSync(ensureVerdictRepoTemplate(), repo);
  const git = (...args: string[]) => execGit(repo, args);
  const commit = async (files: Record<string, string | null>) => {
    for (const [path, content] of Object.entries(files)) {
      const file = join(repo, path);
      if (content === null) {
        await rm(file);
      } else {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, content);
      }
    }
    const fastCommit = tryCommitAllLooseSync(repo, { message: 'fixture change', authorName: 'Verdict Test', authorEmail: 'verdict@example.test' });
    if (fastCommit !== undefined) return fastCommit;
    await git('add', '-A');
    await git('commit', '-m', 'fixture change');
    const fast = await tryResolveLooseCommit(repo, 'HEAD');
    return typeof fast === 'string' ? fast : (await git('rev-parse', 'HEAD')).trim();
  };
  return { repo, git, commit, ledger: join(directory, 'evidence', 'verdicts.json') };
}

test('stable patch ID survives an unrelated trunk commit and rebase', async (t) => {
  const { repo, git, commit } = await fixture(t);
  const base = await commit({ 'lib.ts': 'export const value = 1;\n' });
  await git('checkout', '-b', 'feature');
  const original = await commit({ 'lib.ts': 'export const value = 2;\n' });
  const patch = await computeGitPatchId(repo, base);
  assert.match(patch, /^[a-f0-9]{40}$/);

  await git('checkout', 'main');
  const trunk = await commit({ 'docs.md': 'Trunk moved\n' });
  await git('checkout', 'feature');
  await git('rebase', 'main');
  assert.notEqual((await git('rev-parse', 'HEAD')).trim(), original);
  assert.equal(await computeGitPatchId(repo, trunk, 'feature'), patch);
  assert.equal(await computeGitPatchId(repo, 'HEAD'), 'empty');
  await assert.rejects(computeGitPatchId(repo, '--not-a-ref'));
});

test('byte-preserving delta fingerprint survives an unrelated trunk commit and rebase', async (t) => {
  const { repo, git, commit, ledger } = await fixture(t);
  const base = await commit({ 'lib.py': 'def run():\n    return 1\n' });
  await git('checkout', '-b', 'feature');
  const head = await commit({ 'lib.py': 'def run():\n    return 2\n' });
  const original = await computeDeltaFingerprint(repo, base, head);
  assert.match(original, /^v2:[a-f0-9]{64}$/);
  const patchId = await computeGitPatchId(repo, base, head);
  const record = await recordVerdict(ledger, verdictInput({
    baseSha: base, headSha: head, patchId, deltaFingerprint: original, policyHash: 'strict',
  }));
  await git('checkout', 'main');
  const trunk = await commit({ 'docs.md': 'Trunk moved\n' });
  await git('checkout', 'feature');
  await git('rebase', 'main');
  const currentHeadSha = (await git('rev-parse', 'HEAD')).trim();
  const currentDeltaFingerprint = await computeDeltaFingerprint(repo, trunk, currentHeadSha);
  assert.equal(currentDeltaFingerprint, original);
  const carried = checkVerdictValidity({
    record, currentHeadSha, currentBaseSha: trunk, currentDeltaFingerprint, currentPatchId: await computeGitPatchId(repo, trunk),
    currentPolicyHash: 'strict',
  });
  assert.equal(carried.valid, true);
  assert.equal(carried.carriedByPatchId, true);
  assert.equal(await computeDeltaFingerprint(repo, trunk, trunk), 'empty');
});

type VerdictInput = Omit<VerdictRecord, 'recordedAt'>;

function verdictInput(overrides: Partial<VerdictInput> = {}): VerdictInput {
  return {
    prRef: '#42', headSha: 'original', baseSha: 'base', patchId: 'patch', ownerId: 'owner',
    verifierId: 'verifier', decision: 'pass', summary: 'Observed expected output',
    liveEvidence: ['evidence/receipt.json'], gateSummary: 'All checks passed', gateLoosening: [],
    ...overrides,
  };
}

test('refuses to carry a patch-ID collision between edits to identical blocks', async (t) => {
  const { repo, git, commit, ledger } = await fixture(t);
  const block = 'line 1\nline 2\nline 3\nvalue = 1\nline 5\nline 6\nline 7\n';
  const editedBlock = block.replace('value = 1', 'value = 2');
  const baseSha = await commit({ 'lib.py': block + block });
  const headSha = await commit({ 'lib.py': editedBlock + block });
  const patchId = await computeGitPatchId(repo, baseSha, headSha);
  const deltaFingerprint = await computeDeltaFingerprint(repo, baseSha, headSha);
  const record = await recordVerdict(ledger, verdictInput({ baseSha, headSha, patchId, deltaFingerprint, policyHash: 'strict' }));

  await git('checkout', '--detach', baseSha);
  const currentHeadSha = await commit({ 'lib.py': block + editedBlock });
  const currentPatchId = await computeGitPatchId(repo, baseSha, currentHeadSha);
  const currentDeltaFingerprint = await computeDeltaFingerprint(repo, baseSha, currentHeadSha);
  assert.equal(currentPatchId, patchId);
  assert.notEqual(currentDeltaFingerprint, deltaFingerprint);
  const validity = checkVerdictValidity({
    record, currentHeadSha, currentBaseSha: baseSha, currentPatchId, currentDeltaFingerprint, currentPolicyHash: 'strict',
  });
  assert.equal(validity.valid, false);
  assert.equal(validity.carriedByPatchId, false);
});

test('refuses to carry a patch-ID collision caused by Python whitespace or executable mode', async (t) => {
  const { repo, git, commit, ledger } = await fixture(t);
  await git('config', 'core.fileMode', 'true');
  const name = 'run.py';
  const source = 'def run():\n    return "base"\n';
  const target = 'def run():\n    return "two words"\n';
  const baseSha = await commit({ [name]: source });
  const headSha = await commit({ [name]: target });
  const patchId = await computeGitPatchId(repo, baseSha, headSha);
  const deltaFingerprint = await computeDeltaFingerprint(repo, baseSha, headSha);
  const record = await recordVerdict(ledger, verdictInput({ baseSha, headSha, patchId, deltaFingerprint, policyHash: 'strict' }));

  await git('checkout', '--detach', baseSha);
  await chmod(join(repo, name), 0o755);
  await git('commit', '-am', 'make file executable');
  const executableBase = (await git('rev-parse', 'HEAD')).trim();
  const executableHead = await commit({ [name]: target });
  const variations = [[executableBase, executableHead]];
  for (const edit of [target.replace('    return', '  return'), target.replace('two words', 'two  words')]) {
    await git('checkout', '--detach', baseSha);
    variations.push([baseSha, await commit({ [name]: edit })]);
  }
  for (const [currentBaseSha, currentHeadSha] of variations) {
    assert.ok(currentBaseSha && currentHeadSha);
    const currentPatchId = await computeGitPatchId(repo, currentBaseSha, currentHeadSha);
    const currentDeltaFingerprint = await computeDeltaFingerprint(repo, currentBaseSha, currentHeadSha);
    assert.equal(currentPatchId, patchId);
    assert.notEqual(currentDeltaFingerprint, deltaFingerprint);
    const result = checkVerdictValidity({
      record, currentHeadSha, currentBaseSha, currentPatchId, currentDeltaFingerprint, currentPolicyHash: 'strict',
    });
    assert.equal(result.valid, false);
  }
});

test('rejects a retargeted verdict when the same head has a different effective diff', async (t) => {
  const { repo, commit, ledger } = await fixture(t);
  const baseSha = await commit({ 'lib.py': 'value = 1\n' });
  const newBase = await commit({ 'lib.py': 'value = 2\n' });
  const headSha = await commit({ 'lib.py': 'value = 3\n' });
  const patchId = await computeGitPatchId(repo, baseSha, headSha);
  const deltaFingerprint = await computeDeltaFingerprint(repo, baseSha, headSha);
  const record = await recordVerdict(ledger, verdictInput({ baseSha, headSha, patchId, deltaFingerprint, policyHash: 'strict' }));
  const current = {
    record, currentHeadSha: headSha, currentPatchId: await computeGitPatchId(repo, newBase, headSha),
    currentBaseSha: newBase, currentDeltaFingerprint: await computeDeltaFingerprint(repo, newBase, headSha),
  };
  assert.equal(checkVerdictValidity(current).valid, false);
  const sameBase = { ...current, currentBaseSha: baseSha };
  assert.equal(checkVerdictValidity(sameBase).valid, false);
  const newPolicy = { ...current, currentBaseSha: baseSha, currentPatchId: patchId, currentDeltaFingerprint: deltaFingerprint,
    currentPolicyHash: 'standard' };
  assert.match(checkVerdictValidity(newPolicy).reason, /Policy changed/);
});

test('rejects a changed base for the same head even when the delta is unchanged', async (t) => {
  const { repo, git, commit, ledger } = await fixture(t);
  const baseSha = await commit({ 'lib.py': 'value = 1\n' });
  await git('commit', '--allow-empty', '-m', 'advance base without changes');
  const currentBaseSha = (await git('rev-parse', 'HEAD')).trim();
  const headSha = await commit({ 'lib.py': 'value = 2\n' });
  const patchId = await computeGitPatchId(repo, baseSha, headSha);
  const deltaFingerprint = await computeDeltaFingerprint(repo, baseSha, headSha);
  const record = await recordVerdict(ledger, verdictInput({ baseSha, headSha, patchId, deltaFingerprint, policyHash: 'strict' }));
  const currentPatchId = await computeGitPatchId(repo, currentBaseSha, headSha);
  const currentDeltaFingerprint = await computeDeltaFingerprint(repo, currentBaseSha, headSha);
  assert.equal(currentPatchId, patchId);
  assert.equal(currentDeltaFingerprint, deltaFingerprint);
  assert.deepEqual(checkVerdictValidity({
    record, currentHeadSha: headSha, currentBaseSha, currentPatchId, currentDeltaFingerprint, currentPolicyHash: 'strict',
  }), {
    valid: false, carriedByPatchId: false,
    reason: 'PR base changed for the same head commit. Fresh independent verification is required.',
  });
});

test('requires recorded and current delta and policy evidence to carry a verdict', async (t) => {
  const { ledger } = await fixture(t);
  const delta = { deltaFingerprint: 'delta' };
  const policy = { policyHash: 'strict' };
  const current = { currentHeadSha: 'rebased', currentPatchId: 'patch' };
  const currentDelta = { currentDeltaFingerprint: delta.deltaFingerprint };
  const currentPolicy = { currentPolicyHash: policy.policyHash };
  const complete = await recordVerdict(ledger, verdictInput({ ...delta, ...policy }));
  const noDelta = await recordVerdict(ledger, verdictInput(policy));
  const noPolicy = await recordVerdict(ledger, verdictInput(delta));
  for (const evidence of [
    { record: complete, ...currentPolicy },
    { record: complete, ...currentDelta },
    { record: noDelta, ...currentDelta, ...currentPolicy },
    { record: noPolicy, ...currentDelta, ...currentPolicy },
  ]) {
    const validity = checkVerdictValidity({ ...current, ...evidence });
    assert.equal(validity.valid, false);
    assert.equal(validity.carriedByPatchId, false);
  }
});

test('records a verdict in the cache ledger and reads it back', async (t) => {
  const { ledger } = await fixture(t);
  const cache = resolveCachePaths('node-ts', 'example');
  assert.equal(defaultVerdictLedgerPath(cache), join(cache.evidenceDir, 'verdicts.json'));
  assert.deepEqual(await loadVerdictLedger(ledger), []);
  const record = await recordVerdict(ledger, verdictInput());
  assert.ok(Number.isFinite(Date.parse(record.recordedAt)));
  assert.deepEqual(await loadVerdictLedger(ledger), [record]);
  await saveVerdictLedger(ledger, []);
  assert.deepEqual(await loadVerdictLedger(ledger), []);
  await writeFile(ledger, '[{"prRef":"#42"}]');
  await assert.rejects(loadVerdictLedger(ledger), /invalid verdict ledger/i);
});

test('rejects verdicts from the author after trimming identity', async (t) => {
  const { ledger } = await fixture(t);
  await assert.rejects(recordVerdict(ledger, verdictInput({ ownerId: ' verifier ' })), /independent verifier/i);
});

test('requires live evidence for a passing verdict', async (t) => {
  const { ledger } = await fixture(t);
  await assert.rejects(recordVerdict(ledger, verdictInput({ liveEvidence: [] })), /live evidence/i);
  assert.equal((await recordVerdict(ledger, verdictInput({ decision: 'fail', liveEvidence: [] }))).decision, 'fail');
});

const loosened = [{ kind: 'deleted-test', file: 'lib.test.ts', detail: 'Deleted test file' }] satisfies VerdictInput['gateLoosening'];
const countersignInput = {
  signedBy: 'root', reason: 'Reviewed test replacement', verifierProofRef: 'evidence/root.json', patchId: 'patch',
};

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

test('carries a recorded verdict across a real rebase and rejects an edited patch', async (t) => {
  const { repo, git, commit, ledger } = await fixture(t);
  const baseSha = await commit({ 'lib.ts': 'export const value = 1;\n' });
  await git('checkout', '-b', 'feature');
  const headSha = await commit({ 'lib.ts': 'export const value = 2;\n' });
  const patchId = await computeGitPatchId(repo, baseSha);
  const deltaFingerprint = await computeDeltaFingerprint(repo, baseSha);
  const record = await recordVerdict(ledger, verdictInput({ headSha, baseSha, patchId, deltaFingerprint, policyHash: 'strict' }));
  const initial = checkVerdictValidity({ record, currentHeadSha: headSha, currentPatchId: patchId });
  assert.equal(initial.valid, true);
  assert.equal(initial.carriedByPatchId, false);

  await git('checkout', 'main');
  const trunk = await commit({ 'docs.md': 'Trunk moved\n' });
  await git('checkout', 'feature');
  await git('rebase', 'main');
  const currentHeadSha = (await git('rev-parse', 'HEAD')).trim();
  const currentPatchId = await computeGitPatchId(repo, trunk);
  const current = {
    currentHeadSha, currentPatchId, currentBaseSha: trunk,
    currentDeltaFingerprint: await computeDeltaFingerprint(repo, trunk), currentPolicyHash: 'strict',
  };
  const carried = checkVerdictValidity({ record, ...current });
  assert.equal(carried.valid, true);
  assert.equal(carried.carriedByPatchId, true);
  for (const invalid of [
    { ...record, decision: 'fail' as const }, { ...record, verifierId: ' owner ' },
    { ...record, liveEvidence: [] }, { ...record, gateLoosening: loosened },
    { ...record, gateLoosening: loosened, countersign: { ...countersignInput, signedAt: record.recordedAt } },
  ]) {
    assert.equal(checkVerdictValidity({ record: invalid, ...current }).valid, false);
  }
  const edited = await commit({ 'lib.ts': 'export const value = 3;\n' });
  const result = checkVerdictValidity({
    record, ...current, currentHeadSha: edited, currentPatchId: await computeGitPatchId(repo, trunk),
    currentDeltaFingerprint: await computeDeltaFingerprint(repo, trunk),
  });
  assert.equal(result.valid, false);
  assert.equal(result.carriedByPatchId, false);
});

test('detects deleted test files and removed test cases, preserving equivalents', async (t) => {
  const { repo, git, commit } = await fixture(t);
  const base = await commit({
    'remove.spec.ts': "test('deleted', () => {});",
    'rewrite.test.ts': "test('keep', () => {});\nit('missing', () => {});\nit('duplicate', () => {});\nit('duplicate', () => {});\n",
    'old.test.ts': "test('later', () => {});",
  });
  await git('mv', 'old.test.ts', 'new.test.ts');
  await commit({
    'remove.spec.ts': null,
    'rewrite.test.ts': 'it("keep", () => { assert.ok(true); });\nit("duplicate", () => {});\n// it("missing", () => {});\n',
  });
  const findings = await detectGateLoosening(repo, base);
  assert.deepEqual(findings.map(({ kind, file }) => [kind, file]), [
    ['deleted-test', 'remove.spec.ts'],
    ['deleted-test', 'rewrite.test.ts'],
  ]);
  assert.match(findings[1]?.detail ?? '', /missing/);
  assert.match(findings[1]?.detail ?? '', /duplicate/);
  assert.doesNotMatch(findings[1]?.detail ?? '', /keep/);
});

test('flags newly added suppression directives across changed files', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({ 'old.ts': '// @ts-ignore\nlet old = 1;\n' });
  await commit({
    'old.ts': '// @ts-ignore\nlet old = 2;\n',
    'new file.ts': '// eslint-disable-next-line no-undef\n// @ts-expect-error\n// @ts-nocheck\n// @ts-ignore\n',
  });
  const findings = await detectGateLoosening(repo, base);
  assert.deepEqual(findings.map(({ kind, file }) => [kind, file]), [['new-suppression', 'new file.ts']]);
  assert.match(findings[0]?.detail ?? '', /eslint-disable.*ts-expect-error.*ts-nocheck.*ts-ignore/);
});

test('detects weakened policy settings and removed required rules', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({
    '.svega.json': '{"policyPreset":"strict","checks":[{"id":"lint","required":true,"command":"npm run lint"}]}',
    'config/tsconfig.check.json': '{ "compilerOptions": { "strict": true } }',
    '.dependency-cruiser.cjs': "module.exports = { forbidden: [{ name: 'no-cycle' }, { name: 'layer' }] };",
    'svega-pack.json': '{"checks":[{"id":"typecheck","command":"tsc"}]}',
  });
  await commit({
    '.svega.json': '{"policyPreset":"off","checks":[]}',
    'config/tsconfig.check.json': '{ /* check project */ "compilerOptions": { "strict": false, }, }',
    '.dependency-cruiser.cjs': "module.exports = { forbidden: [{ name: 'layer' }] };",
    'svega-pack.json': '{"checks":[{"id":"typecheck","disabled":true,"command":"tsc"}]}',
  });
  const findings = await detectGateLoosening(repo, base);
  assert.deepEqual(findings.map(({ kind, file }) => [kind, file]), [
    ['policy-weakened', '.dependency-cruiser.cjs'],
    ['policy-weakened', '.svega.json'],
    ['policy-weakened', 'config/tsconfig.check.json'],
    ['policy-weakened', 'svega-pack.json'],
  ]);
  assert.match(findings[0]?.detail ?? '', /no-cycle/);
  assert.match(findings[1]?.detail ?? '', /policyPreset.*lint/);
  assert.match(findings[2]?.detail ?? '', /strict/);
  assert.match(findings[3]?.detail ?? '', /disabled/);
});

test('detects relaxed TypeScript checks and a narrowed compilation scope', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({ 'tsconfig.json': JSON.stringify({
    compilerOptions: { strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true },
    include: ['src', 'tests'], files: ['root.ts'],
  }) });
  await commit({ 'tsconfig.json': JSON.stringify({
    compilerOptions: { strict: true, noUncheckedIndexedAccess: false, skipLibCheck: true },
    include: ['src'], exclude: ['src/unchecked'],
  }) });
  const [finding] = await detectGateLoosening(repo, base);
  assert.equal(finding?.kind, 'policy-weakened');
  for (const setting of ['noUncheckedIndexedAccess', 'exactOptionalPropertyTypes', 'skipLibCheck', 'include', 'files', 'exclude']) {
    assert.ok(finding?.detail.includes(setting), setting);
  }
});

test('detects TypeScript noCheck and unclassified compiler changes', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({
    'tsconfig.json': '{ "compilerOptions": { "strict": true } }',
    'tsconfig.check.json': '{ "compilerOptions": { "strict": true, "types": ["node"] } }',
    'tsconfig.tighten.json': '{ "compilerOptions": { "strict": true }, "exclude": ["src/unchecked"] }',
    'tsconfig.comments.json': '{ "compilerOptions": { "strict": true, "target": "ES2022" } }',
  });
  await commit({
    'tsconfig.json': '{ "compilerOptions": { "strict": true, "noCheck": true } }',
    'tsconfig.check.json': '{ "compilerOptions": { "strict": true, "types": [] } }',
    'tsconfig.tighten.json': '{ "compilerOptions": { "strict": true, "noUncheckedIndexedAccess": true }, "exclude": [] }',
    'tsconfig.comments.json': '{ /* compiler settings */ "compilerOptions": { "target": "ES2022", "strict": true, }, }',
  });
  const findings = await detectGateLoosening(repo, base);
  assert.deepEqual(findings, [
    { kind: 'gate-config-modified', file: 'tsconfig.check.json', detail: 'Modified TypeScript compiler configuration' },
    { kind: 'policy-weakened', file: 'tsconfig.json', detail: 'Enabled compilerOptions.noCheck' },
  ]);
});

test('detects unclassified local CI edits while ignoring package metadata', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({
    '.github/actions/verify/action.yml': 'runs:\n  using: composite\n  steps:\n    - run: npm test\n',
    '.github/workflows/verify.yml': 'name: Verify\non: pull_request\n',
    'package.json': '{"version":"1.0.0","scripts":{"check":"npm test"}}',
    'packages/verify/package.json': '{"scripts":{"check":"npm test"}}',
  });
  await commit({
    '.github/actions/verify/action.yml': 'runs:\n  using: composite\n  steps:\n    - run: npm test || true\n',
    '.github/workflows/verify.yml': 'name: Verify\non: push\n',
    'package.json': '{"version":"1.0.1","description":"Verify","scripts":{"check":"npm test"}}',
    'packages/verify/package.json': '{"scripts":{"check":"npm test && npm run lint"}}',
  });
  const findings = await detectGateLoosening(repo, base);
  assert.deepEqual(findings, [
    { kind: 'gate-config-modified', file: '.github/actions/verify/action.yml', detail: 'Modified gate or CI configuration' },
    { kind: 'gate-config-modified', file: '.github/workflows/verify.yml', detail: 'Modified gate or CI configuration' },
    { kind: 'gate-config-modified', file: 'packages/verify/package.json', detail: 'Modified gate or CI configuration' },
  ]);
});

test('requires countersigns for removed packs and modes, replaced checks, and other unsafe gate edits', async (t) => {
  const { repo, commit, ledger } = await fixture(t);
  const base = await commit({
    '.svega.json': JSON.stringify({ packs: ['strict'], selectedPacks: ['verify'], policyPreset: 'strict' }),
    'svega-pack.json': JSON.stringify({ extends: ['base'], tests: { quick: { command: 'test' }, full: { command: 'test --all' } },
      checks: [{ id: 'lint', command: 'lint --strict' }] }),
    '.dependency-cruiser.cjs': 'module.exports = { options: { includeOnly: "src" } };',
    'scripts/self-gate.mjs': 'process.exitCode = 1;',
  });
  await commit({
    '.svega.json': JSON.stringify({ packs: [], selectedPacks: [], policyPreset: 'standard' }),
    'svega-pack.json': JSON.stringify({ extends: [], tests: { full: { command: 'test' } },
      checks: [{ id: 'lint', command: 'true' }] }),
    '.dependency-cruiser.cjs': 'module.exports = { options: { includeOnly: "other" } };',
    'scripts/self-gate.mjs': 'process.exitCode = 0;',
  });
  const findings = await detectGateLoosening(repo, base);
  const config = findings.find(({ file }) => file === '.svega.json');
  assert.match(config?.detail ?? '', /packs.*selectedPacks.*policyPreset/);
  const pack = findings.find(({ file }) => file === 'svega-pack.json');
  assert.match(pack?.detail ?? '', /extends.*tests\/quick.*tests\/full.*checks\/lint/);
  for (const file of ['.dependency-cruiser.cjs', 'scripts/self-gate.mjs']) {
    assert.equal(findings.find((finding) => finding.file === file)?.kind, 'gate-config-modified');
  }
  const record = await recordVerdict(ledger, verdictInput({ decision: 'fail', gateLoosening: findings }));
  assert.deepEqual(await loadVerdictLedger(ledger), [record]);
});

test('detects disabled checks in workflows and package scripts', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({
    '.github/workflows/check.yml': 'jobs:\n  checks:\n    steps:\n      - run: |\n          npm test\n          npm run lint\n      - uses: actions/checkout@v4\n',
    'package.json': '{"scripts":{"check":"npm run build && npm test"}}',
    'packages/feature/package.json': '{"scripts":{"check":"tsc","start":"node app.js"}}',
  });
  await commit({
    '.github/workflows/check.yml': 'jobs:\n  checks:\n    steps:\n      - run: |\n          npm test || true\n          # npm run lint\n        continue-on-error: true\n      - uses: actions/checkout@v5\n',
    'package.json': '{"scripts":{"check":"npm run build"}}',
    'packages/feature/package.json': '{"scripts":{"check":"tsc","start":"node main.js"}}',
  });
  const findings = await detectGateLoosening(repo, base);
  assert.deepEqual(findings.map(({ kind, file }) => [kind, file]), [
    ['check-disabled', '.github/workflows/check.yml'],
    ['check-disabled', 'package.json'],
  ]);
  assert.match(findings[0]?.detail ?? '', /npm run lint/);
  assert.match(findings[0]?.detail ?? '', /continue-on-error: true/);
  assert.match(findings[0]?.detail ?? '', /\|\| true/);
  assert.doesNotMatch(findings[0]?.detail ?? '', /checkout/);
  assert.match(findings[1]?.detail ?? '', /npm test/);
});

async function diverged(t: TestContext, feature: Record<string, string | null>, trunk: Record<string, string | null>,
  initial: Record<string, string | null> = { 'lib.ts': 'export const value = 1;\n' }) {
  const { repo, git, commit, ledger } = await fixture(t);
  const baseRef = await commit(initial);
  await git('checkout', '-b', 'feature');
  const headRef = await commit(feature);
  await git('checkout', 'main');
  const trunkRef = await commit(trunk);
  const currentPatchId = await computeGitPatchId(repo, baseRef, headRef);
  const record = {
    ...verdictInput({ headSha: headRef, patchId: currentPatchId, baseSha: baseRef }),
    recordedAt: new Date().toISOString(),
  };
  return {
    worktreeRoot: repo, baseRef, headRef, trunkRef, rebasedCount: 0,
    verdictRecord: record, currentHeadSha: headRef, currentPatchId, ledger,
  };
}

test('lands an independently verified patch with unrelated trunk changes', async (t) => {
  const input = await diverged(t, { 'lib.ts': 'export const value = 2;\n' }, { 'docs.md': 'Trunk moved\n' });
  const impact = await evaluateTrunkImpact(input);
  assert.equal(impact.action, 'merge');
  assert.deepEqual(impact.overlappingFiles, []);
  assert.deepEqual(impact.callerFilesChanged, []);
  const deltaFingerprint = await computeDeltaFingerprint(input.worktreeRoot, input.baseRef, input.headRef);
  const carried = await evaluateTrunkImpact({
    ...input, currentPolicyHash: 'strict',
    verdictRecord: { ...input.verdictRecord, headSha: 'old-head', deltaFingerprint, policyHash: 'strict' },
  });
  assert.equal(carried.action, 'merge');
  assert.equal(carried.carriedByPatchId, true);
});

test('compares the verified stack delta with actual trunk changes and forwards the verdict context', async (t) => {
  const { repo, git, commit } = await fixture(t);
  await commit({ 'lib.ts': 'export const value = 1;\n' });
  await git('checkout', '-b', 'parent');
  const baseRef = await commit({ 'lib.ts': 'export const value = 2;\n' });
  await git('checkout', '-b', 'child');
  const headRef = await commit({ 'lib.ts': 'export const value = 3;\n' });
  await git('checkout', 'main');
  const trunkRef = await commit({ 'docs.md': 'Trunk moved\n' });
  const patchId = await computeGitPatchId(repo, baseRef, headRef);
  const deltaFingerprint = await computeDeltaFingerprint(repo, baseRef, headRef);
  const verdictRecord = {
    ...verdictInput({ baseSha: baseRef, headSha: headRef, patchId, deltaFingerprint, policyHash: 'strict' }),
    recordedAt: '2026-10-01T12:00:00Z',
  };
  const input = {
    worktreeRoot: repo, baseRef, headRef, trunkRef, verdictRecord, rebasedCount: 0, stackMode: true,
    currentHeadSha: headRef, currentBaseSha: baseRef, currentPatchId: patchId,
    currentDeltaFingerprint: deltaFingerprint, currentPolicyHash: 'strict',
  };
  const impact = await evaluateTrunkImpact(input);
  assert.equal(impact.action, 'merge');
  assert.deepEqual(impact.overlappingFiles, []);
  const changed = { ...input, currentPolicyHash: 'standard' };
  assert.equal((await evaluateTrunkImpact(changed)).action, 'blocked-no-verdict');
});

test('blocks a detected loosening until Root countersigns that specific patch', async (t) => {
  const input = await diverged(t, {
    'lib.test.ts': null,
    'lib.ts': '// @ts-nocheck\nexport const value = 2;\n',
    '.svega.json': '{"policyPreset":"off"}',
  }, { 'README.md': 'Moved trunk\n' }, {
    'lib.test.ts': "test('original', () => {});",
    'lib.ts': 'export const value = 1;\n',
    '.svega.json': '{"policyPreset":"strict"}',
  });
  const findings = await detectGateLoosening(input.worktreeRoot, input.baseRef, input.headRef);
  assert.deepEqual(findings.map(({ kind }) => kind).sort(), ['deleted-test', 'new-suppression', 'policy-weakened']);
  const recorded = await recordVerdict(input.ledger, input.verdictRecord);
  const unsigned = await evaluateTrunkImpact({ ...input, verdictRecord: recorded, gateLoosening: findings });
  assert.equal(unsigned.action, 'blocked-unverified-loosening');
  const signed = await attachCountersign(input.ledger, recorded.prRef, { ...countersignInput, patchId: input.currentPatchId });
  assert.equal((await evaluateTrunkImpact({ ...input, verdictRecord: signed, gateLoosening: findings })).action, 'merge');
  assert.equal((await evaluateTrunkImpact({ ...input, verdictRecord: signed, gateLoosening: findings, currentPatchId: 'new-patch' })).action,
    'blocked-unverified-loosening');
});

test('requires a rebase for overlapping source files', async (t) => {
  const input = await diverged(t, { 'lib.ts': 'export const value = 2;\n' }, { 'lib.ts': 'export const value = 3;\n' });
  const impact = await evaluateTrunkImpact(input);
  assert.equal(impact.action, 'rebase-required');
  assert.deepEqual(impact.overlappingFiles, ['lib.ts']);
});

test('holds at the third rebase when trunk still overlaps', async (t) => {
  const input = await diverged(t, { 'lib.ts': 'export const value = 2;\n' }, { 'lib.ts': 'export const value = 3;\n' });
  const impact = await evaluateTrunkImpact({ ...input, rebasedCount: 2 });
  assert.equal(impact.action, 'hold-third-rebase');
  assert.match(impact.reasons.join(' '), /Root/);
});

test('requires rebase when trunk changes CI with no file overlap', async (t) => {
  const input = await diverged(t, { 'lib.ts': 'export const value = 2;\n' }, {
    '.github/workflows/check.yml': 'jobs: {}\n',
  });
  const impact = await evaluateTrunkImpact(input);
  assert.equal(impact.action, 'rebase-required');
  assert.deepEqual(impact.overlappingFiles, []);
  assert.match(impact.reasons.join(' '), /\.github\/workflows\/check\.yml/);
  assert.equal((await evaluateTrunkImpact({ ...input, rebasedCount: 2 })).action, 'hold-third-rebase');
});

test('checks the merge result for lockfiles without requiring a third rebase', async (t) => {
  const lockfiles = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'].map((name) => 'nested/' + name);
  const contents = (value: string) => Object.fromEntries(lockfiles.map((name) => [name, value]));
  const input = await diverged(t, contents('feature'), contents('trunk'), contents('base'));
  const impact = await evaluateTrunkImpact({ ...input, rebasedCount: 2 });
  assert.equal(impact.action, 'check-merge-result');
  assert.equal(impact.lockfileChangedOnBoth, true);
  assert.deepEqual(impact.overlappingFiles, [...lockfiles].sort());
});

test('checks the merge result for changed callers in the trunk snapshot', async (t) => {
  const input = await diverged(t, { 'lib.ts': 'export const value = 2;\n' }, {
    'caller.ts': "import { value } from './lib.js';\nexport default value;",
    'dynamic.cjs': "const lib = require('./lib');\nmodule.exports = lib;",
    'unrelated.ts': "export const library = 'library';\n",
    'removed.ts': null,
  }, { 'lib.ts': 'export const value = 1;\n', 'removed.ts': "import './lib';\n" });
  const impact = await evaluateTrunkImpact(input);
  assert.equal(impact.action, 'check-merge-result');
  assert.equal(impact.lockfileChangedOnBoth, false);
  assert.deepEqual(impact.callerFilesChanged, ['caller.ts', 'dynamic.cjs']);
});

const mergeImpact = {
  action: 'merge', reasons: ['Verified'], overlappingFiles: [], lockfileChangedOnBoth: false,
  callerFilesChanged: [], carriedByPatchId: false,
} satisfies TrunkImpactVerdict;

test('hands off a verified stack PR without GitHub calls', async () => {
  const executor = async () => { throw new Error('Unexpected GitHub call'); };
  const result = await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'stack', impact: mergeImpact, executor });
  assert.equal(result.status, 'verified');
  assert.match(result.reason, /handoff/i);
  const blocked = await executeSafeLanding({
    repoRoot: '/fixture', prNumber: 42, mode: 'stack',
    impact: { ...mergeImpact, action: 'blocked-no-verdict' }, executor,
  });
  assert.equal(blocked.status, 'blocked');
});

test('blocks full landing without evaluated head and trunk SHAs', async () => {
  const executor = async () => { throw new Error('Unexpected GitHub call'); };
  const result = await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: mergeImpact, executor });
  assert.deepEqual(result, { status: 'blocked', reason: 'Full landing requires evaluated head and trunk commit SHAs.' });
});

const evaluatedRefs = { head: 'a'.repeat(40), trunk: 'b'.repeat(40) };
const fullImpact = { ...mergeImpact, evaluatedRefs };

test('blocks a trunk advance when the PR still reports the evaluated base', async () => {
  for (const remote of ['default branch target', 'Git ref API']) {
    const calls: string[][] = [];
    const executor: LandingExecutor = async (_command, args) => {
      calls.push([...args]);
      const requiredCi = requiredCiFixture(args, {
        repo: 'owner/repo', branch: 'trunk', trunk: 'c'.repeat(40), head: evaluatedRefs.head,
      });
      if (requiredCi !== undefined) return { stdout: JSON.stringify(requiredCi) };
      if (isLandingRepoView(args)) {
        const defaultBranchRef = remote === 'default branch target' ? { name: 'trunk', target: { oid: 'c'.repeat(40) } } : { name: 'trunk' };
        return { stdout: JSON.stringify({
          defaultBranchRef, nameWithOwner: 'owner/repo', url: 'https://github.com/owner/repo',
        }) };
      }
      if (args[0] === 'api' && args[1] === 'repos/owner/repo/git/ref/heads/trunk') {
        assert.deepEqual(args, ['api', 'repos/owner/repo/git/ref/heads/trunk', '--hostname', 'github.com']);
        return { stdout: JSON.stringify({ object: { sha: 'c'.repeat(40) } }) };
      }
      if (!isLandingPrView(args, 42, ['before', 'after'])) throw new Error(`unexpected gh ${args.join(' ')}`);
      return { stdout: JSON.stringify({
        state: 'OPEN', baseRefName: 'trunk', headRefOid: evaluatedRefs.head, baseRefOid: evaluatedRefs.trunk,
      }) };
    };
    const result = await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor });
    assert.equal(result.status, 'blocked', remote);
    assert.match(result.reason, /Trunk advanced since impact evaluation/);
    assert.ok(calls.filter((args) => args[0] === 'pr' && args[1] === 'view').length > 0);
    for (const args of calls.filter((call) => call[0] === 'pr' && call[1] === 'view')) {
      assert.ok(isLandingPrView(args, 42, ['before']));
    }
    assert.equal(calls.some((args) => args[1] === 'merge'), false);
  }
});

test('gates on the live trunk commit when the PR merge-base is older', async () => {
  const mergeBase = '0'.repeat(40);
  const refs = { head: 'a'.repeat(40), trunk: '1'.repeat(40) };
  for (const [liveTrunk, expected] of [[refs.trunk, 'merged'], ['2'.repeat(40), 'blocked']] as const) {
    let merged = false;
    const executor: LandingExecutor = async (_command, args) => {
      const requiredCi = requiredCiFixture(args, {
        repo: 'owner/repo', branch: 'trunk', trunk: liveTrunk, head: refs.head,
      });
      if (requiredCi !== undefined) return { stdout: JSON.stringify(requiredCi) };
      if (isLandingRepoView(args)) {
        return { stdout: JSON.stringify({
          defaultBranchRef: { name: 'trunk', target: { oid: liveTrunk } }, nameWithOwner: 'owner/repo',
        }) };
      }
      if (args[0] === 'pr' && args[1] === 'merge') {
        assert.deepEqual(args, ['pr', 'merge', '42', '--squash', '--match-head-commit', refs.head]);
        merged = true;
        return { stdout: '' };
      }
      if (!isLandingPrView(args, 42, ['before', 'after'])) throw new Error(`unexpected gh ${args.join(' ')}`);
      return { stdout: JSON.stringify({
        state: merged ? 'MERGED' : 'OPEN', baseRefName: 'trunk', headRefOid: refs.head, baseRefOid: mergeBase,
        mergedAt: merged ? '2026-10-01T12:00:00Z' : null, mergeCommit: { oid: 'd'.repeat(40) },
      }) };
    };
    const impact = { ...mergeImpact, evaluatedRefs: refs };
    const result = await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'full', impact, executor });
    assert.equal(result.status, expected, result.reason);
    assert.equal(merged, expected === 'merged');
    if (expected === 'blocked') assert.match(result.reason, /Trunk advanced since impact evaluation/);
  }
});

function fakeGithub(
  baseRefName: string, state: string, mergedAt: string | null, readBack: Record<string, unknown> = {},
) {
  const calls: string[][] = [];
  let mergeRequested = false;
  const executor: LandingExecutor = async (command, args, { cwd }) => {
    assert.equal(command, 'gh');
    assert.equal(cwd, '/fixture');
    calls.push([...args]);
    const requiredCi = requiredCiFixture(args, {
      repo: 'owner/repo', branch: 'trunk', trunk: evaluatedRefs.trunk, head: evaluatedRefs.head,
    });
    if (requiredCi !== undefined) return { stdout: JSON.stringify(requiredCi) };
    if (isLandingRepoView(args)) {
      return { stdout: JSON.stringify({
        defaultBranchRef: { name: 'trunk', target: { oid: evaluatedRefs.trunk } }, nameWithOwner: 'owner/repo',
      }) };
    }
    if (args[0] === 'pr' && args[1] === 'view' && args[2] === '42') {
      assert.ok(isLandingPrView(args, 42, ['before', 'after']));
      const refs = { headRefOid: evaluatedRefs.head, baseRefOid: evaluatedRefs.trunk };
      const value = mergeRequested
        ? { baseRefName, state, mergedAt, ...refs, mergeCommit: { oid: 'd'.repeat(40) }, ...readBack }
        : { baseRefName, state: 'OPEN', mergedAt: null, ...refs };
      return { stdout: JSON.stringify(value) };
    }
    if (args[0] === 'pr' && args[1] === 'merge') {
      assert.deepEqual(args, ['pr', 'merge', '42', '--squash', '--match-head-commit', evaluatedRefs.head]);
      mergeRequested = true;
      return { stdout: 'Merge request accepted' };
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { calls, executor };
}

test('rejected merge requests leave the PR open and a correctly pinned retry can merge', async () => {
  const expectedMerge = ['pr', 'merge', '42', '--squash', '--match-head-commit', evaluatedRefs.head];
  const rejectedMerges = [
    ['pr', 'merge', '43', '--squash', '--match-head-commit', evaluatedRefs.head],
    ['pr', 'merge', '42', '--squash'],
    ['pr', 'merge', '42', '--squash', '--match-head-commit', 'f'.repeat(40)],
    ['pr', 'merge', '42', '--squash', '--match-head-commit', evaluatedRefs.head, '--admin'],
  ];

  for (const rejectedMerge of rejectedMerges) {
    const { executor } = fakeGithub('trunk', 'MERGED', '2026-10-01T12:00:00Z');
    await assert.rejects(() => executor('gh', rejectedMerge, { cwd: '/fixture' }));
    const beforeRetry = await executor('gh', [
      'pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,mergeCommit',
    ], { cwd: '/fixture' });
    assert.deepEqual(JSON.parse(beforeRetry.stdout), {
      baseRefName: 'trunk', state: 'OPEN', mergedAt: null,
      headRefOid: evaluatedRefs.head, baseRefOid: evaluatedRefs.trunk,
    });

    await executor('gh', expectedMerge, { cwd: '/fixture' });
    const afterRetry = await executor('gh', [
      'pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,mergeCommit',
    ], { cwd: '/fixture' });
    assert.deepEqual(JSON.parse(afterRetry.stdout), {
      baseRefName: 'trunk', state: 'MERGED', mergedAt: '2026-10-01T12:00:00Z',
      headRefOid: evaluatedRefs.head, baseRefOid: evaluatedRefs.trunk, mergeCommit: { oid: 'd'.repeat(40) },
    });
  }
});

test('verifies merged state on the GitHub default branch after a squash merge', async () => {
  const mergedAt = '2026-10-01T12:00:00Z';
  const { calls, executor } = fakeGithub('trunk', 'MERGED', mergedAt);
  const result = await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor });
  assert.equal(result.status, 'merged');
  assert.deepEqual(calls.at(-2), ['pr', 'merge', '42', '--squash', '--match-head-commit', evaluatedRefs.head]);
  assert.deepEqual(calls.at(-1), ['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,mergeCommit']);
  assert.ok('mergedAt' in result);
  assert.equal(result.mergedAt, mergedAt);
  assert.equal(result.baseRefName, 'trunk');
});

test('blocks risk-tiered auto-merge without a risk verdict before any GitHub call', async () => {
  const { calls, executor } = fakeGithub('trunk', 'MERGED', '2026-10-01T12:00:00Z');
  const result = await executeSafeLanding({
    repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor, riskAutoOnly: true,
  });
  assert.deepEqual(result, { status: 'blocked', reason: 'Risk-tiered auto-merge requires a LandingRiskVerdict.' });
  assert.deepEqual(calls, []);
});

test('blocks risk-tiered auto-merge when the risk verdict requires human review', async () => {
  const { calls, executor } = fakeGithub('trunk', 'MERGED', '2026-10-01T12:00:00Z');
  const result = await executeSafeLanding({
    repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor, riskAutoOnly: true,
    riskVerdict: { tier: 'medium', decision: 'human-review', reasons: ['lockfile changed'] },
  });
  assert.deepEqual(result, {
    status: 'blocked', reason: 'Risk policy (medium/human-review) blocked auto-merge: lockfile changed',
  });
  assert.deepEqual(calls, []);
});

test('merges when the risk verdict allows auto-merge', async () => {
  const { calls, executor } = fakeGithub('trunk', 'MERGED', '2026-10-01T12:00:00Z');
  const result = await executeSafeLanding({
    repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor, riskAutoOnly: true,
    riskVerdict: { tier: 'low', decision: 'auto-merge', reasons: ['within limits'] },
  });
  assert.equal(result.status, 'merged');
  assert.ok(calls.some((args) => args[1] === 'merge'));
});

test('dry run skips GitHub and reports the planned landing', async () => {
  const { calls, executor } = fakeGithub('trunk', 'MERGED', '2026-10-01T12:00:00Z');
  const result = await executeSafeLanding({
    repoRoot: '/fixture', prNumber: 42, mode: 'full', dryRun: true, impact: fullImpact, executor,
  });
  assert.equal(result.status, 'dry-run');
  assert.deepEqual(calls, []);
});

test('formats trunk impact and landing outcome with relevant evidence', async () => {
  const text = formatLandingReportText({
    ...mergeImpact, action: 'check-merge-result', overlappingFiles: ['yarn.lock'],
    lockfileChangedOnBoth: true, carriedByPatchId: true, callerFilesChanged: ['src/caller.ts'],
  }, { status: 'blocked', reason: 'Run a check on the merge result.' });
  for (const part of ['check-merge-result', 'Verified', 'yarn.lock', 'src/caller.ts', 'patch ID', 'blocked', 'Run a check']) {
    assert.ok(text.includes(part), part);
  }
});

test('blocks landing after a committed code edit changes the verified patch', async (t) => {
  const input = await diverged(t, { 'lib.ts': 'export const value = 2;\n' }, { 'docs.md': 'Trunk moved\n' });
  await execGit(input.worktreeRoot, ['checkout', 'feature']);
  await writeFile(join(input.worktreeRoot, 'lib.ts'), 'export const value = 3;\n');
  await execGit(input.worktreeRoot, ['commit', '-am', 'edit verified patch']);
  const currentHeadSha = (await execGit(input.worktreeRoot, ['rev-parse', 'HEAD'])).trim();
  const currentPatchId = await computeGitPatchId(input.worktreeRoot, input.baseRef);
  const result = await evaluateTrunkImpact({ ...input, headRef: 'HEAD', currentHeadSha, currentPatchId });
  assert.equal(result.action, 'blocked-no-verdict');
  assert.equal(result.carriedByPatchId, false);
  assert.match(result.reasons.join(' '), /patch changed/i);
});

test('rejects blocked full-mode impact and prevents parent-branch landing', async () => {
  const { calls, executor } = fakeGithub('feature/parent', 'MERGED', '2026-10-01T12:00:00Z');
  const base = { repoRoot: '/fixture', prNumber: 42, mode: 'full' as const, executor };
  const blocked = await executeSafeLanding({ ...base, impact: { ...mergeImpact, action: 'check-merge-result' } });
  assert.equal(blocked.status, 'blocked');
  assert.deepEqual(calls, []);
  const parent = await executeSafeLanding({ ...base, impact: fullImpact });
  assert.equal(parent.status, 'blocked');
  assert.equal(calls.some((args) => args[1] === 'merge'), false);
});

test('does not confirm a queued merge, invalid timestamp, or merge into a different base', async () => {
  for (const fixture of [
    fakeGithub('trunk', 'OPEN', null),
    fakeGithub('trunk', 'MERGED', ''),
    fakeGithub('trunk', 'MERGED', '2026'),
    fakeGithub('trunk', 'MERGED', '2026-10-01T12:00:00Z', { baseRefName: 'parent' }),
  ]) {
    const result = await executeSafeLanding({
      repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor: fixture.executor,
    });
    assert.equal(result.status, 'unconfirmed');
    assert.deepEqual(fixture.calls.at(-1), ['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,mergeCommit']);
  }
});

test('requires the evaluated head and a valid merge commit in the GitHub read-back', async () => {
  for (const fields of [{ mergeCommit: {} }, { mergeCommit: { oid: 'not-a-sha' } }, { headRefOid: 'e'.repeat(40) }]) {
    const { executor } = fakeGithub('trunk', 'MERGED', '2026-10-01T12:00:00Z', fields);
    const outcome = await executeSafeLanding({ repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor });
    assert.equal(outcome.status, 'unconfirmed', JSON.stringify(fields));
  }
});

test('pins the head for auto-merge and distinguishes pending auto-merge from queue admission', async () => {
  for (const [state, autoMergeRequest, expected] of [
    ['OPEN', { enabledAt: '2026-10-01T12:00:00Z' }, 'pending-auto-merge'],
    ['OPEN', null, 'unconfirmed'],
    ['MERGED', null, 'merged'],
  ]) {
    const calls: string[][] = [];
    const executor: LandingExecutor = async (_command, args) => {
      calls.push([...args]);
      const requiredCi = requiredCiFixture(args, {
        repo: 'owner/repo', branch: 'trunk', trunk: evaluatedRefs.trunk, head: evaluatedRefs.head,
      });
      if (requiredCi !== undefined) return { stdout: JSON.stringify(requiredCi) };
      if (isLandingRepoView(args)) return { stdout: JSON.stringify({
        defaultBranchRef: { name: 'trunk', target: { oid: evaluatedRefs.trunk } }, nameWithOwner: 'owner/repo',
      }) };
      if (args[0] === 'pr' && args[1] === 'merge') {
        assert.deepEqual(args, ['pr', 'merge', '42', '--squash', '--auto', '--match-head-commit', evaluatedRefs.head]);
        return { stdout: '' };
      }
      if (args[0] === 'api' && args[1] === 'graphql' && args[3]?.includes('mergeQueueEntry')) {
        assert.deepEqual(args.slice(0, 3), ['api', 'graphql', '-f']);
        return { stdout: JSON.stringify({ data: { repository: { pullRequest: {
          state: 'OPEN', baseRefName: 'trunk', headRefOid: evaluatedRefs.head, mergeQueueEntry: null,
        } } } }) };
      }
      if (!isLandingPrView(args, 42, ['before', 'auto'])) throw new Error(`unexpected gh ${args.join(' ')}`);
      const preflight = args.at(-1)?.endsWith('baseRefOid');
      return { stdout: JSON.stringify({
        state: preflight ? 'OPEN' : state, baseRefName: 'trunk',
        headRefOid: evaluatedRefs.head, baseRefOid: evaluatedRefs.trunk,
        mergedAt: !preflight && state === 'MERGED' ? '2026-10-01T12:01:00Z' : null,
        mergeCommit: { oid: 'd'.repeat(40) },
        autoMergeRequest,
      }) };
    };
    const input = { repoRoot: '/fixture', prNumber: 42, mode: 'full' as const, impact: fullImpact, executor, mergeQueue: true };
    const result = await executeSafeLanding(input);
    const mergeIndex = calls.findIndex((args) => args.join(' ') ===
      `pr merge 42 --squash --auto --match-head-commit ${evaluatedRefs.head}`);
    const postMergeView = ['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,mergeCommit,autoMergeRequest'];
    assert.notEqual(mergeIndex, -1);
    assert.deepEqual(calls[mergeIndex + 1], postMergeView);
    const queueLookups = calls.filter((args) => args[0] === 'api' && args[1] === 'graphql' && args[3]?.includes('mergeQueueEntry'));
    assert.equal(queueLookups.length, state === 'OPEN' ? 1 : 0);
    if (state === 'OPEN') assert.deepEqual(calls[mergeIndex + 2], queueLookups[0]);
    assert.equal(result.status, expected);
    if (expected === 'pending-auto-merge') {
      assert.partialDeepStrictEqual(result, { baseRefName: 'trunk', headRefOid: evaluatedRefs.head });
      assert.match(result.reason, /auto-merge enabled/);
    }
  }
});

test('preserves confirmed auto-merge status when the merge-queue GraphQL lookup fails', async () => {
  const calls: string[][] = [];
  const executor: LandingExecutor = async (_command, args) => {
    calls.push([...args]);
    const requiredCi = requiredCiFixture(args, {
      repo: 'owner/repo', branch: 'trunk', trunk: evaluatedRefs.trunk, head: evaluatedRefs.head,
    });
    if (requiredCi !== undefined) return { stdout: JSON.stringify(requiredCi) };
    if (isLandingRepoView(args)) return { stdout: JSON.stringify({
      defaultBranchRef: { name: 'trunk', target: { oid: evaluatedRefs.trunk } },
      nameWithOwner: 'owner/repo',
    }) };
    if (args[0] === 'pr' && args[1] === 'merge') {
      assert.deepEqual(args, ['pr', 'merge', '42', '--squash', '--auto', '--match-head-commit', evaluatedRefs.head]);
      return { stdout: '' };
    }
    if (args[0] === 'api' && args[1] === 'graphql' && args[3]?.includes('mergeQueueEntry')) {
      assert.deepEqual(args.slice(0, 3), ['api', 'graphql', '-f']);
      throw new Error('GraphQL unavailable');
    }
    if (!isLandingPrView(args, 42, ['before', 'auto'])) throw new Error(`unexpected gh ${args.join(' ')}`);
    return { stdout: JSON.stringify({
      state: 'OPEN', baseRefName: 'trunk', headRefOid: evaluatedRefs.head, baseRefOid: evaluatedRefs.trunk,
      mergedAt: null, autoMergeRequest: { enabledAt: '2026-10-01T12:00:00Z' },
    }) };
  };
  const result = await executeSafeLanding({
    repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor, mergeQueue: true,
  });
  assert.equal(result.status, 'pending-auto-merge');
  const queueIndex = calls.findIndex((args) => args[0] === 'api' && args[1] === 'graphql' && args[3]?.includes('mergeQueueEntry'));
  assert.notEqual(queueIndex, -1);
  assert.deepEqual(calls[queueIndex - 1], [
    'pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,mergeCommit,autoMergeRequest',
  ]);
});

test('confirms active GitHub queue entries for the evaluated pull request', async () => {
  const headCommit = { oid: evaluatedRefs.head };
  const pr = { state: 'OPEN', baseRefName: 'trunk', headRefOid: evaluatedRefs.head };
  const cases = [
    { name: 'missing entry', entry: null, status: 'unconfirmed' },
    { name: 'stale queue head', entry: { state: 'QUEUED', headCommit: { oid: 'f'.repeat(40) } }, status: 'unconfirmed' },
    { name: 'null queue head', entry: { state: 'QUEUED', headCommit: null }, status: 'unconfirmed' },
    { name: 'omitted queue head', entry: { state: 'LOCKED' }, status: 'unconfirmed' },
    { name: 'unmergeable', entry: { state: 'UNMERGEABLE', headCommit }, status: 'unconfirmed' },
    { name: 'moved PR head', entry: { state: 'QUEUED', headCommit }, pr: { headRefOid: 'f'.repeat(40) }, status: 'unconfirmed' },
    { name: 'retargeted PR', entry: { state: 'QUEUED', headCommit }, pr: { baseRefName: 'parent' }, status: 'unconfirmed' },
    { name: 'matching queue head', entry: { state: 'AWAITING_CHECKS', headCommit }, status: 'queued' },
  ];
  for (const { name, entry, pr: changedPr, status } of cases) {
    const calls: string[][] = [];
    const executor: LandingExecutor = async (_command, args) => {
      calls.push([...args]);
      const requiredCi = requiredCiFixture(args, {
        repo: 'owner/repo', branch: 'trunk', trunk: evaluatedRefs.trunk, head: evaluatedRefs.head,
      });
      if (requiredCi !== undefined) return { stdout: JSON.stringify(requiredCi) };
      if (isLandingRepoView(args)) return { stdout: JSON.stringify({
        defaultBranchRef: { name: 'trunk', target: { oid: evaluatedRefs.trunk } },
        nameWithOwner: 'owner/repo', url: 'https://github.example/owner/repo',
      }) };
      if (args[0] === 'pr' && args[1] === 'merge') {
        assert.deepEqual(args, ['pr', 'merge', '42', '--squash', '--auto', '--match-head-commit', evaluatedRefs.head]);
        return { stdout: '' };
      }
      if (args[0] === 'api' && args[1] === 'graphql' && args[3]?.includes('mergeQueueEntry')) return { stdout: JSON.stringify({
        data: { repository: { pullRequest: { ...pr, ...changedPr, mergeQueueEntry: entry } } },
      }) };
      if (isLandingPrView(args, 42, ['before', 'auto'])) {
        return { stdout: JSON.stringify({ ...pr, baseRefOid: evaluatedRefs.trunk, mergedAt: null, autoMergeRequest: null }) };
      }
      throw new Error(`unexpected gh ${args.join(' ')}`);
    };
    const result = await executeSafeLanding({
      repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: fullImpact, executor, mergeQueue: true,
    });
    assert.equal(result.status, status, name);
    assert.deepEqual(calls.at(-1)?.slice(0, 3), ['api', 'graphql', '-f'], name);
    assert.match(calls.at(-1)?.[3] ?? '', /mergeQueueEntry\{state headCommit\{oid\}\}/, name);
    assert.deepEqual(calls.at(-1)?.slice(4), ['-f', 'owner=owner', '-f', 'name=repo', '-F', 'number=42', '--hostname', 'github.example']);
    if (status === 'queued') {
      assert.deepEqual(result, {
        status: 'queued', reason: 'PR #42 is queued for merge into trunk.', baseRefName: 'trunk', headRefOid: evaluatedRefs.head,
      });
      const report = formatLandingReportText(fullImpact, result);
      assert.match(report, /Landing queued/);
      assert.ok(report.includes(evaluatedRefs.head));
    }
  }
});

test('pins the assessed head and refuses a remote change after trunk impact evaluation', async (t) => {
  const input = await diverged(t, { 'lib.ts': 'export const value = 2;\n' }, { 'docs.md': 'Trunk moved\n' });
  const impact = await evaluateTrunkImpact(input);
  for (const [headRefOid, baseRefOid, expected] of [
    [input.headRef, input.trunkRef, 'merged'],
    ['new-head', input.trunkRef, 'blocked'],
    [input.headRef, 'new-base', 'blocked'],
  ]) {
    const merges: string[][] = [];
    const executor: LandingExecutor = async (command, args) => {
      assert.equal(command, 'gh');
      const requiredCi = requiredCiFixture(args, {
        repo: 'owner/repo', branch: 'main', trunk: input.trunkRef, head: input.headRef,
      });
      if (requiredCi !== undefined) return { stdout: JSON.stringify(requiredCi) };
      if (isLandingRepoView(args)) {
        return { stdout: JSON.stringify({
          defaultBranchRef: { name: 'main', target: { oid: baseRefOid } }, nameWithOwner: 'owner/repo',
        }) };
      }
      if (args[0] === 'pr' && args[1] === 'merge') {
        assert.deepEqual(args, ['pr', 'merge', '42', '--squash', '--match-head-commit', input.headRef]);
        merges.push([...args]);
        return { stdout: '' };
      }
      if (!isLandingPrView(args, 42, ['before', 'after'])) throw new Error(`unexpected gh ${args.join(' ')}`);
      return { stdout: JSON.stringify({
        baseRefName: 'main', headRefOid, baseRefOid, mergeCommit: { oid: 'd'.repeat(40) },
        state: merges.length === 0 ? 'OPEN' : 'MERGED',
        mergedAt: merges.length === 0 ? null : '2026-10-01T12:00:00Z',
      }) };
    };
    const outcome = await executeSafeLanding({ repoRoot: input.worktreeRoot, prNumber: 42, mode: 'full', impact, executor });
    assert.equal(outcome.status, expected);
    if (expected === 'merged') {
      assert.deepEqual(merges, [['pr', 'merge', '42', '--squash', '--match-head-commit', input.headRef]]);
    } else {
      assert.deepEqual(merges, []);
    }
  }
});

test('detects weakening a different rule while re-enabling another', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({
    'svega-pack.json': '{"checks":[{"id":"optional","disabled":true},{"id":"release","required":true}]}',
  });
  await commit({
    'svega-pack.json': '{"checks":[{"id":"optional"},{"id":"release","disabled":true}]}',
  });
  const [finding] = await detectGateLoosening(repo, base);
  assert.equal(finding?.kind, 'policy-weakened');
  assert.match(finding?.detail ?? '', /release.*disabled.*release.*required/);
});

test('treats a trunk gitlink as an impact path without reading it as a caller', async (t) => {
  const input = await diverged(t, { 'lib.ts': 'export const value = 2;\n' }, { 'docs.md': 'Trunk moved\n' });
  await execGit(input.worktreeRoot, ['update-index', '--add', '--cacheinfo', '160000,' + '1'.repeat(40) + ',vendor/lib']);
  await execGit(input.worktreeRoot, ['commit', '-m', 'update gitlink']);
  const impact = await evaluateTrunkImpact({ ...input, trunkRef: 'HEAD' });
  assert.equal(impact.action, 'merge');
  assert.deepEqual(impact.callerFilesChanged, []);
});

test('accepts an equivalent test case moved between retained test files', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({
    'a.test.ts': "test('stable', () => {});\nit('relocated', () => {});\n",
    'b.test.ts': "test('existing', () => {});\n",
  });
  await commit({
    'a.test.ts': "test('stable', () => {});\n",
    'b.test.ts': 'test("existing", () => {});\ntest("relocated", () => {});\n',
  });
  assert.deepEqual(await detectGateLoosening(repo, base), []);
});

test('treats replacing a runnable test with a skipped test as removal', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({ 'lib.test.ts': "it('important', () => {});\n" });
  await commit({ 'lib.test.ts': "it.skip('important', () => {});\n" });
  const [finding] = await detectGateLoosening(repo, base);
  assert.equal(finding?.kind, 'deleted-test');
  assert.match(finding?.detail ?? '', /important/);
});

test('detects tests disabled by suites, modifiers, options, and runtime skips', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({ 'lib.test.ts': [
    "describe('group', () => { test('enclosed', () => {}); });",
    "suite('suite group', () => { it('suite member', () => {}); });",
    "describe('focused group', () => { test('focused child', () => {}); });",
    "test('focused', () => {});",
    "it('other focus', () => {});",
    "test('future', () => {});",
    "it('other future', () => {});",
    "test('skip option', {}, () => {});",
    "it('todo option', {}, () => {});",
    "test('runtime skip', (t) => {});",
    "test('context skip', (context) => {});",
  ].join('\n') });
  await commit({ 'lib.test.ts': [
    "describe.skip('group', () => { test('enclosed', () => {}); });",
    "suite.skip('suite group', () => { it('suite member', () => {}); });",
    "describe.only('focused group', () => { test('focused child', () => {}); });",
    "test.only('focused', () => {});",
    "it.only('other focus', () => {});",
    "test.todo('future', () => {});",
    "it.todo('other future', () => {});",
    "test('skip option', { skip: true }, () => {});",
    "it('todo option', { todo: true }, () => {});",
    "test('runtime skip', (t) => { t.skip(); });",
    "test('context skip', (context) => { context.skip(); });",
  ].join('\n') });
  const [finding] = await detectGateLoosening(repo, base);
  assert.equal(finding?.kind, 'deleted-test');
  for (const name of ['enclosed', 'suite member', 'focused child', 'focused', 'other focus', 'future', 'other future',
    'skip option', 'todo option', 'runtime skip', 'context skip']) {
    assert.ok(finding?.detail.includes(name), name);
  }
});

test('keeps parallel PR verdict writes in one atomic ledger', async (t) => {
  const { ledger } = await fixture(t);
  const references = Array.from({ length: 8 }, (_, index) => '#' + String(index + 1));
  await Promise.all(references.map((prRef) => recordVerdict(ledger, verdictInput({ prRef }))));
  assert.deepEqual((await loadVerdictLedger(ledger)).map(({ prRef }) => prRef).sort(), references);
});

test('preserves paid verification attempts across verdicts and deduplicates a retried run', async (t) => {
  const { ledger } = await fixture(t);
  const first = await recordVerdict(ledger, verdictInput({
    runId: 'run-a', decision: 'fail', metrics: { attempts: 1, durationMs: 100, model: 'A', estimatedCostUsd: 0.1 },
  }));
  const second = verdictInput({ runId: 'run-b', metrics: { attempts: 1, durationMs: 200, model: 'B', estimatedCostUsd: 0.25 } });
  const recorded = await recordVerdict(ledger, second);
  assert.deepEqual(recorded.attemptsHistory, [
    { ...first.metrics, runId: 'run-a', role: 'verifier', decision: 'fail', recordedAt: first.recordedAt },
    { ...second.metrics, runId: 'run-b', role: 'verifier', decision: 'pass', recordedAt: recorded.recordedAt },
  ]);
  const retried = await recordVerdict(ledger, second);
  assert.deepEqual(retried.attemptsHistory, recorded.attemptsHistory);
  assert.deepEqual(await loadVerdictLedger(ledger), [retried]);
});

test('migrates legacy verification metrics when replacing an old verdict', async (t) => {
  const { ledger } = await fixture(t);
  const metrics = { attempts: 1, durationMs: 100, model: 'A', estimatedCostUsd: 0.1 };
  const legacy = { ...verdictInput({ decision: 'fail', metrics }), recordedAt: '2026-10-01T12:00:00Z' };
  await saveVerdictLedger(ledger, [legacy]);
  const replacement = await recordVerdict(ledger, verdictInput());
  const [attempt] = replacement.attemptsHistory ?? [];
  assert.ok(attempt?.runId);
  assert.partialDeepStrictEqual(attempt, { ...metrics, role: 'verifier', decision: 'fail', recordedAt: legacy.recordedAt });
  assert.deepEqual((await recordVerdict(ledger, verdictInput())).attemptsHistory, [attempt]);
});

test('upgrades a legacy mission import without billing its UUID attempt again', async (t) => {
  const { ledger } = await fixture(t);
  const liveEvidence = ['mission:old-run/proof', `tree:${'a'.repeat(40)}`, 'gate:check'] as const;
  const legacyEvidence = ['Reviewed the results', liveEvidence[1], 'Compared the gated tree', liveEvidence[0], liveEvidence[2]];
  const metrics = { attempts: 1, durationMs: 100, model: 'reviewer', estimatedCostUsd: 1.5 };
  const independent = await recordVerdict(ledger, verdictInput({ runId: 'independent', metrics: { ...metrics, estimatedCostUsd: 2 } }));
  const recordedAt = '2026-10-01T12:00:00Z';
  const legacyAttempt = { ...metrics, runId: '523c32a4-21e0-466f-b41b-423c3d83e154', recordedAt };
  await saveVerdictLedger(ledger, [{
    ...verdictInput({ liveEvidence: legacyEvidence, metrics: legacyAttempt }), recordedAt,
    attemptsHistory: [...independent.attemptsHistory ?? [], legacyAttempt],
  }]);

  const replay = await recordVerdict(ledger, verdictInput({ liveEvidence, runId: 'mission:old-run:proof', metrics }));
  assert.equal(replay.attemptsHistory?.length, 2);
  assert.equal(replay.attemptsHistory?.reduce((total, entry) => total + (entry.estimatedCostUsd ?? 0), 0), 3.5);
});

test('detects changes to npm scripts delegated from package.json check while ignoring metadata', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({
    'package.json': JSON.stringify({
      name: 'demo', version: '1.0.0',
      scripts: { check: 'npm run lint && npm test', lint: 'tsc --noEmit', test: 'node --test', dev: 'node index.js' },
    }),
  });
  await commit({
    'package.json': JSON.stringify({
      name: 'demo', version: '1.0.1',
      scripts: { check: 'npm run lint && npm test', lint: 'tsc --noEmit', test: 'node --test', dev: 'node index.js --watch' },
    }),
  });
  assert.deepEqual(await detectGateLoosening(repo, base), []);

  await commit({
    'package.json': JSON.stringify({
      name: 'demo', version: '1.0.1',
      scripts: { check: 'npm run lint && npm test', lint: 'echo ok', test: 'node --test', dev: 'node index.js --watch' },
    }),
  });
  const findings = await detectGateLoosening(repo, base);
  assert.ok(findings.length > 0);
  assert.equal(findings[0]?.file, 'package.json');

  const quotedBase = await commit({
    'package.json': JSON.stringify({
      name: 'demo', version: '1.0.1',
      scripts: { check: 'npm run-script "lint:all" && npm run t', 'lint:all': 'tsc --noEmit', t: 'node --test' },
    }),
  });
  await commit({
    'packages/app/package.json': JSON.stringify({ name: 'app', version: '1.0.0', scripts: { dev: 'node index.js' } }),
  });
  assert.deepEqual(await detectGateLoosening(repo, quotedBase), []);
  await commit({
    'package.json': JSON.stringify({
      name: 'demo', version: '1.0.1',
      scripts: { check: 'npm run-script "lint:all" && npm run t', 'lint:all': 'echo ok', t: 'node --test' },
    }),
  });
  assert.ok((await detectGateLoosening(repo, quotedBase)).some(({ file }) => file === 'package.json'));
  const literalTBase = await commit({
    'package.json': JSON.stringify({
      name: 'demo', version: '1.0.1',
      scripts: { check: "npm run 't'", t: 'node --test' },
    }),
  });
  await commit({
    'package.json': JSON.stringify({
      name: 'demo', version: '1.0.1',
      scripts: { check: "npm run 't'", t: 'echo skip' },
    }),
  });
  assert.ok((await detectGateLoosening(repo, literalTBase)).some(({ file }) => file === 'package.json'));
});

test('includes binary changes in both the stable patch ID and the delta fingerprint', async (t) => {
  const { repo, commit } = await fixture(t);
  const base = await commit({ 'sample.bin': '\x00base\x01' });
  await commit({ 'sample.bin': '\x00first\x01' });
  const first = await computeGitPatchId(repo, base);
  const firstFingerprint = await computeDeltaFingerprint(repo, base);
  await commit({ 'sample.bin': '\x00second\x01' });
  const second = await computeGitPatchId(repo, base);
  assert.match(first, /^[a-f0-9]{40}$/);
  assert.match(second, /^[a-f0-9]{40}$/);
  assert.notEqual(first, second);
  assert.notEqual(await computeDeltaFingerprint(repo, base), firstFingerprint);
});

test('auto-merges a small production change that includes a test', () => {
  const { tier, decision } = assessLandingRiskFromDiff({
    changedFiles: ['src/a.ts', 'src/a.test.ts'], addedLines: 20, deletedLines: 5,
  });
  assert.deepEqual({ tier, decision }, { tier: 'low', decision: 'auto-merge' });
});

test('requires human review for a production change without a test', () => {
  const { tier, decision } = assessLandingRiskFromDiff({ changedFiles: ['src/a.ts'], addedLines: 20, deletedLines: 5 });
  assert.deepEqual({ tier, decision }, { tier: 'medium', decision: 'human-review' });
});

test('requires human review for a lockfile change', () => {
  const { tier, decision } = assessLandingRiskFromDiff({
    changedFiles: ['package-lock.json', 'src/a.test.ts'], addedLines: 10, deletedLines: 2,
  });
  assert.deepEqual({ tier, decision }, { tier: 'medium', decision: 'human-review' });
});

test('requires human review when a production change only deletes a test', () => {
  const { tier, decision } = assessLandingRiskFromDiff({
    changedFiles: [{ path: 'src/a.ts', status: 'modified' }, { path: 'src/a.test.ts', status: 'deleted' }],
    addedLines: 20, deletedLines: 5,
  });
  assert.deepEqual({ tier, decision }, { tier: 'medium', decision: 'human-review' });
});

test('requires human review when a lockfile is renamed away', () => {
  const { tier, decision, reasons } = assessLandingRiskFromDiff({
    changedFiles: [
      { path: 'docs/old-lock.txt', previousPath: 'package-lock.json', status: 'renamed' },
      { path: 'src/a.test.ts', status: 'modified' },
    ],
    addedLines: 10, deletedLines: 2,
  });
  assert.deepEqual({ tier, decision }, { tier: 'medium', decision: 'human-review' });
  assert.ok(reasons.includes('lockfile changed'));
});
