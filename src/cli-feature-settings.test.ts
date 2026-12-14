import assert from 'node:assert/strict';
import test from 'node:test';
import { parseNameList, unattendedDeployment, unattendedDigest } from './cli-feature-settings.js';
import { computeConfigHash } from './core/trust.js';

const env = { SVEGA_UNATTENDED_FEATURES: 'app, Zeta', SVEGA_AUDIT_PERCENT: '10' };
const roster = Object.freeze(['reviewer', 'Auditor']);

test('the feature list is explicit, trimmed and unique', () => {
  assert.deepEqual(parseNameList(' app , Zeta ', 'features'), ['app', 'Zeta']);
  assert.throws(() => unattendedDeployment({ SVEGA_AUDIT_PERCENT: '10' }, roster), /SVEGA_UNATTENDED_FEATURES is required/);
  for (const features of ['', ' ', ',app', 'app,', 'app,,other', 'app, \t,other']) {
    assert.throws(
      () => unattendedDeployment({ ...env, SVEGA_UNATTENDED_FEATURES: features }, roster),
      /SVEGA_UNATTENDED_FEATURES must not contain a blank entry/,
    );
  }
  assert.throws(
    () => unattendedDeployment({ ...env, SVEGA_UNATTENDED_FEATURES: 'app, app ' }, roster),
    /SVEGA_UNATTENDED_FEATURES must not contain a duplicate entry/,
  );
});

test('the audit sample requires one to three ASCII digits in the range 0 through 100', () => {
  const sample = (percent: string | undefined) => unattendedDeployment({ ...env, SVEGA_AUDIT_PERCENT: percent }, roster);
  assert.equal(sample('0').auditPercent, 0);
  assert.equal(sample('005').auditPercent, 5);
  assert.equal(sample('100').auditPercent, 100);
  for (const percent of [undefined, '', '101', '0001', '-1', '+5', '1.5', '1e1', ' 5', '5 ', '5\n', '５']) {
    assert.throws(() => sample(percent), /SVEGA_AUDIT_PERCENT must be an integer from 0 to 100/, String(percent));
  }
});

test('the supplied verifier roster must already contain distinct, trimmed names', () => {
  assert.throws(() => Reflect.apply(unattendedDeployment, undefined, [env]), /SVEGA_AUTHORIZED_VERIFIERS is required/);
  for (const invalid of [[], [''], ['a', ' '], [' a'], ['a '], ['a', 'a']]) {
    assert.throws(() => unattendedDeployment(env, invalid), /SVEGA_AUTHORIZED_VERIFIERS/, JSON.stringify(invalid));
  }
});

test('deployment sorts copies by code unit and reads only the two deployment settings', () => {
  const deployment = unattendedDeployment({
    ...env,
    get SVEGA_VERIFIER_SIGNING_KEY(): string {
      throw new Error('unexpected signing key access');
    },
  }, roster);
  assert.deepEqual(deployment, { features: ['Zeta', 'app'], auditPercent: 10, roster: ['Auditor', 'reviewer'] });
  assert.notEqual(deployment.roster, roster);
});

test('the digest binds only the normalized features, sample, roster and effective policy', () => {
  const deployment = unattendedDeployment(env, roster);
  const withExtraField = { ...deployment, unrelated: 'unused' };
  const digest = unattendedDigest(withExtraField, 'policy');
  const expected = computeConfigHash({
    features: ['Zeta', 'app'], auditPercent: 10, roster: ['Auditor', 'reviewer'], policyHash: 'policy',
  });
  assert.equal(digest, expected);
  const reordered = unattendedDeployment({ ...env, SVEGA_UNATTENDED_FEATURES: ' Zeta , app ' }, ['Auditor', 'reviewer']);
  assert.equal(unattendedDigest(reordered, 'policy'), digest);
  const unrelated = unattendedDeployment({ ...env, SVEGA_VERIFIER_SIGNING_KEY: 'unused' }, roster);
  assert.equal(unattendedDigest(unrelated, 'policy'), digest);
  const fewerFeatures = unattendedDeployment({ ...env, SVEGA_UNATTENDED_FEATURES: 'app' }, roster);
  const resampled = unattendedDeployment({ ...env, SVEGA_AUDIT_PERCENT: '5' }, roster);
  assert.notEqual(unattendedDigest(fewerFeatures, 'policy'), digest);
  assert.notEqual(unattendedDigest(resampled, 'policy'), digest);
  assert.notEqual(unattendedDigest(unattendedDeployment(env, ['reviewer']), 'policy'), digest);
  assert.notEqual(unattendedDigest(deployment, 'changed-policy'), digest);
});
