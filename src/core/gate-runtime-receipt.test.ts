import assert from 'node:assert/strict';
import test from 'node:test';
import { isGateRuntimeReceipt } from './gate-runtime-receipt.js';

const sha40 = '1'.repeat(40);
const digest = '3'.repeat(64);
const cliDigest = '4'.repeat(64);
const buildId = '8'.repeat(64);

const receipt = {
  schemaVersion: 1,
  baseSha: sha40,
  headSha: '5'.repeat(40),
  policyHash: digest,
  checkPolicyHash: '6'.repeat(64),
  cli: { status: 'matches', entry: 'bin/svega', buildId, modulesSha256: cliDigest },
  bundledSkills: { sha256: '7'.repeat(64), files: 2 },
};

test('accepts same and different task and applied policy hashes', () => {
  assert.equal(isGateRuntimeReceipt(receipt), true);
  assert.equal(isGateRuntimeReceipt({ ...receipt, checkPolicyHash: digest }), true);
});

test('does not treat legacy input without a receipt as a receipt', () => {
  assert.equal(isGateRuntimeReceipt({ headSha: receipt.headSha, baseSha: receipt.baseSha, policyHash: digest }), false);
});

test('accepts all non-matching CLI statuses with only status', () => {
  for (const status of ['missing', 'mismatch', 'invalid', 'unavailable', 'changed']) {
    assert.equal(isGateRuntimeReceipt({ ...receipt, cli: { status } }), true, status);
  }
});

test('accepts a null skills snapshot', () => {
  assert.equal(isGateRuntimeReceipt({ ...receipt, bundledSkills: null }), true);
});

test('round trips through JSON', () => {
  assert.equal(isGateRuntimeReceipt(JSON.parse(JSON.stringify(receipt))), true);
});

test('accepts both supported CLI entries with a build digest', () => {
  assert.equal(isGateRuntimeReceipt(receipt), true);
  assert.equal(isGateRuntimeReceipt({ ...receipt, cli: { ...receipt.cli, entry: 'dist/cli.js' } }), true);
});

test('rejects missing, null, extra, or inherited required receipt fields', () => {
  const missing = { ...receipt } as Record<string, unknown>;
  delete missing.headSha;
  assert.equal(isGateRuntimeReceipt(missing), false);
  assert.equal(isGateRuntimeReceipt(null), false);
  assert.equal(isGateRuntimeReceipt({ ...receipt, extra: true }), false);
  const inherited = Object.assign(Object.create({ schemaVersion: 1 }), { ...receipt });
  delete inherited.schemaVersion;
  assert.equal(isGateRuntimeReceipt(inherited), false);
  assert.equal(isGateRuntimeReceipt({ ...receipt, cli: { ...receipt.cli, extra: true } }), false);
  assert.equal(isGateRuntimeReceipt({ ...receipt, bundledSkills: { ...receipt.bundledSkills, extra: true } }), false);
});

test('rejects malformed digests and mixed object id widths', () => {
  for (const bad of ['', '0'.repeat(64), 'A'.repeat(64), 'g'.repeat(64), sha40]) {
    assert.equal(isGateRuntimeReceipt({ ...receipt, policyHash: bad }), false, bad);
  }
  assert.equal(isGateRuntimeReceipt({ ...receipt, headSha: '8'.repeat(64) }), false);
  assert.equal(isGateRuntimeReceipt({ ...receipt, baseSha: '0'.repeat(40) }), false);
});

test('rejects malformed skills counts and CLI claims', () => {
  for (const files of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN]) {
    assert.equal(isGateRuntimeReceipt({ ...receipt, bundledSkills: { ...receipt.bundledSkills, files } }), false);
  }
  assert.equal(isGateRuntimeReceipt({ ...receipt, bundledSkills: { sha256: '0'.repeat(64), files: 1 } }), false);
  assert.equal(isGateRuntimeReceipt({ ...receipt, cli: { ...receipt.cli, modulesSha256: '0'.repeat(64) } }), false);
  assert.equal(isGateRuntimeReceipt({ ...receipt, cli: { status: 'matches', entry: 'other', buildId, modulesSha256: cliDigest } }), false);
  assert.equal(isGateRuntimeReceipt({ ...receipt, cli: { status: 'matches', buildId, modulesSha256: cliDigest } }), false);
  assert.equal(isGateRuntimeReceipt({ ...receipt, cli: { status: 'matches', entry: 'dist/cli.js', buildId: '1.0.0', modulesSha256: cliDigest } }), false);
  assert.equal(isGateRuntimeReceipt({ ...receipt, cli: { status: 'matches', entry: 'bin/svega', buildId, modulesSha256: cliDigest, version: '1.0.0' } }), false);
  assert.equal(isGateRuntimeReceipt({ ...receipt, cli: { status: 'matches', entry: 'bin/svega', buildId: '', modulesSha256: cliDigest } }), false);
});

test('rejects malformed CLI build digests', () => {
  const invalidBuildIds = [
    '1.0.0',
    '0'.repeat(64),
    'A'.repeat(64),
    'a'.repeat(63),
    'a'.repeat(65),
    '../' + 'a'.repeat(61),
    ' ' + 'a'.repeat(63),
    'a'.repeat(63) + ' ',
  ];
  const results = invalidBuildIds.map((invalidBuildId) =>
    isGateRuntimeReceipt({ ...receipt, cli: { ...receipt.cli, buildId: invalidBuildId } }),
  );
  assert.deepEqual(results, invalidBuildIds.map(() => false), invalidBuildIds.join(', '));
});

test('rejects arrays and unsupported schema versions', () => {
  assert.equal(isGateRuntimeReceipt([]), false);
  assert.equal(isGateRuntimeReceipt({ ...receipt, schemaVersion: 2 }), false);
});
