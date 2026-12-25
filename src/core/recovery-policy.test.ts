import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { listAutomationHolds, recordAutomationHold, resolveAutomationHold, type AutomationHold, type AutomationIncident } from './automation-hold.js';
import { budgetRecoveryDigest, recoveryPolicyDigest } from './recovery-policy.js';
import { computeConfigHash } from './trust.js';

const policyDigest = 'a'.repeat(64);
const incident: AutomationIncident = {
  featureId: 'checkout',
  revision: 'b'.repeat(40),
  reason: 'ci',
  policyDigest,
};

async function store(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'svega-recovery-policy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'holds');
}

async function resolvedHold(dir: string, value: AutomationIncident): Promise<AutomationHold> {
  const hold = await recordAutomationHold(dir, value);
  await resolveAutomationHold(dir, hold.id, 'test operator', 'synthetic fixture');
  return hold;
}

test('no matching resolved holds preserve the original digest', async (t) => {
  const dir = await store(t);
  const unrelated = await resolvedHold(dir, { ...incident, featureId: 'search' });
  assert.equal(recoveryPolicyDigest(policyDigest, ['checkout'], [unrelated]), policyDigest);
  assert.equal(recoveryPolicyDigest(policyDigest, [], [unrelated]), policyDigest);
});

test('matching features, wildcard, and release holds invalidate the digest', async (t) => {
  const dir = await store(t);
  const checkout = await resolvedHold(dir, incident);
  const wildcard = await resolvedHold(dir, { ...incident, featureId: '*' });
  const release = await resolvedHold(dir, { ...incident, featureId: '@release', reason: 'release' });
  assert.equal(
    recoveryPolicyDigest(policyDigest, ['checkout'], [checkout, wildcard, release]),
    computeConfigHash({ policyDigest, resolvedHoldIds: [checkout.id, wildcard.id, release.id].sort() }),
  );
});

test('each successive incident for a feature remains part of the digest', async (t) => {
  const dir = await store(t);
  const first = await resolvedHold(dir, incident);
  const second = await resolvedHold(dir, { ...incident, revision: 'c'.repeat(40) });
  assert.notEqual(first.id, second.id);
  assert.equal(
    recoveryPolicyDigest(policyDigest, ['checkout'], [first, second]),
    computeConfigHash({ policyDigest, resolvedHoldIds: [first.id, second.id].sort() }),
  );
});

test('pending holds are absent from the resolved input', async (t) => {
  const dir = await store(t);
  const pending = await recordAutomationHold(dir, incident);
  const unresolved = await listAutomationHolds(dir);
  assert.deepEqual(unresolved, [pending]);
  assert.equal(recoveryPolicyDigest(policyDigest, ['checkout'], []), policyDigest);
});

test('sorting, duplicate references, and policy changes are stable', async (t) => {
  const dir = await store(t);
  const checkout = await resolvedHold(dir, incident);
  const wildcard = await resolvedHold(dir, { ...incident, featureId: '*' });
  const reversed = [wildcard, checkout, checkout];
  const original = [...reversed];
  const expected = computeConfigHash({ policyDigest, resolvedHoldIds: [checkout.id, wildcard.id].sort() });
  assert.equal(recoveryPolicyDigest(policyDigest, ['checkout'], reversed), expected);
  assert.deepEqual(reversed, original);
  assert.notEqual(recoveryPolicyDigest('d'.repeat(64), ['checkout'], [wildcard, checkout]), expected);
});

test('frozen input collections are accepted without mutation', async (t) => {
  const dir = await store(t);
  const hold = await resolvedHold(dir, incident);
  const holds = Object.freeze([hold]);
  const features = Object.freeze(['checkout']);
  const expected = computeConfigHash({ policyDigest, resolvedHoldIds: [hold.id] });
  assert.equal(recoveryPolicyDigest(policyDigest, features, holds), expected);
});

test('a budget recovery digest covers every resolved global and release hold and nothing else', async (t) => {
  const dir = await store(t);
  const checkout = await resolvedHold(dir, incident);
  const first = await resolvedHold(dir, { ...incident, featureId: '*' });
  const second = await resolvedHold(dir, { ...incident, featureId: '*', revision: 'c'.repeat(40) });
  const release = await resolvedHold(dir, { ...incident, featureId: '@release', reason: 'release' });
  assert.equal(budgetRecoveryDigest([]), undefined);
  assert.equal(budgetRecoveryDigest([checkout]), undefined);
  const states = [[first], [release], [first, second], [first, second, release]].map(budgetRecoveryDigest);
  assert.equal(new Set(states).size, 4);
  assert.equal(budgetRecoveryDigest([release, checkout, second, first, first]), states[3]);
  assert.throws(() => budgetRecoveryDigest([{ ...first, id: 'A'.repeat(64) }]), TypeError);
});

test('malformed applicable IDs are rejected', async (t) => {
  const dir = await store(t);
  const hold = await resolvedHold(dir, incident);
  const malformed = [
    'A'.repeat(64),
    'a'.repeat(63),
    '0'.repeat(64),
    7,
    ['a'.repeat(64)],
    new String('a'.repeat(64)),
  ];
  for (const id of malformed) {
    assert.throws(
      () => recoveryPolicyDigest(policyDigest, ['checkout'], [{ ...hold, id } as unknown as AutomationHold]),
      TypeError,
    );
  }
});
