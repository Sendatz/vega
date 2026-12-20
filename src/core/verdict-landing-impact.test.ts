import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateTrunkImpact } from './landing.js';
import {
  attachCountersign, computeDeltaFingerprint, computeGitPatchId, detectGateLoosening, recordVerdict,
} from './verdict-ledger.js';
import { countersignInput, diverged, fixture, verdictInput } from './verdict-landing.test.fixture.js';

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
