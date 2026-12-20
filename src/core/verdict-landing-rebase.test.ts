import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  checkVerdictValidity, computeDeltaFingerprint, computeGitPatchId, detectGateLoosening, recordVerdict,
} from './verdict-ledger.js';
import { countersignInput, fixture, loosened, verdictInput } from './verdict-landing.test.fixture.js';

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
