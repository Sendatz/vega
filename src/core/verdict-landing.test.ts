import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkVerdictValidity, computeDeltaFingerprint, computeGitPatchId, recordVerdict } from './verdict-ledger.js';
import { fixture, verdictInput } from './verdict-landing.test.fixture.js';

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
  await git('update-index', '--cacheinfo', `100755,${(await git('rev-parse', `HEAD:${name}`)).trim()},${name}`);
  await git('commit', '-m', 'make file executable');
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
