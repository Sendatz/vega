import assert from 'node:assert/strict';
import test from 'node:test';
import type { PackScope, VerifyPackConfig } from '../types.js';
import { formatPolicyExplainText, mergePolicyPacks, validatePolicyPack } from './policy-pack.js';

function entry(scope: PackScope, verify: VerifyPackConfig) {
  return { manifest: { version: 1 as const, id: `${scope}-pack`, name: scope, scope, verify }, source: `test:${scope}` };
}

test('policy packs accept only a positive integer UI verification limit', () => {
  const { manifest } = entry('org', { timeoutMs: 500 });
  assert.equal(validatePolicyPack(manifest).verify?.timeoutMs, 500);
  for (const timeoutMs of [0, -1, 1.5, '500', null, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => validatePolicyPack({ ...manifest, verify: { timeoutMs } }),
      /pack\.verify\.timeoutMs must be a positive integer/);
  }
});

test('the UI verification limit is inherited, overridden by later layers, and explained', () => {
  const org = entry('org', { command: 'verify-ui', timeoutMs: 500 });
  const inherited = mergePolicyPacks([org, entry('team', { env: { MODE: 'ci' } })]);
  assert.equal(inherited.verify?.timeoutMs, 500);
  assert.equal(mergePolicyPacks([org, entry('team', { timeoutMs: 900 })]).verify?.timeoutMs, 900);
  assert.match(formatPolicyExplainText(inherited), /^ {2}timeoutMs 500 \(team\/team-pack\)$/m);
});

test('a policy without a UI verification limit gains no timeout field', () => {
  const resolved = mergePolicyPacks([entry('org', { command: 'verify-ui' })]);
  assert.ok(resolved.verify);
  assert.equal(Object.hasOwn(resolved.verify, 'timeoutMs'), false);
  assert.doesNotMatch(formatPolicyExplainText(resolved), /timeoutMs/);
});
