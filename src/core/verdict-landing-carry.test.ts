import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveCachePaths } from './cache.js';
import {
  checkVerdictValidity, computeDeltaFingerprint, computeGitPatchId, defaultVerdictLedgerPath,
  loadVerdictLedger, recordVerdict, saveVerdictLedger,
} from './verdict-ledger.js';
import { fixture, verdictInput } from './verdict-landing.test.fixture.js';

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
