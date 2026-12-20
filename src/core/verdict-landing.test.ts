import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { VerdictRecord } from '../types.js';
import { copyDirSync, resolveCachePaths, resolveCacheRoot } from './cache.js';
import { execGit, tryCommitAllLooseSync, tryResolveLooseCommit } from './git.js';
import {
  evaluateTrunkImpact, executeSafeLanding, type LandingExecutor,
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

