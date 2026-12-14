import assert from 'node:assert/strict';
import test from 'node:test';
import { assertReviewedVerifier, verifierCredentials } from './cli-feature-reviewer.js';

const env = Object.freeze({
  SVEGA_VERIFIER_SIGNING_KEY: '  fixture value\n',
  SVEGA_AUTHORIZED_VERIFIERS: ' Reviewer , Auditor ',
});
const record = Object.freeze({ ownerId: 'owner', verifierId: ' Reviewer ' });

test('credentials preserve the signing key and trim roster entries in order', () => {
  assert.deepEqual(verifierCredentials(env), { signingKey: '  fixture value\n', roster: ['Reviewer', 'Auditor'] });
});

test('credentials require a nonblank signing key', () => {
  for (const signingKey of [undefined, '', ' \t\n']) {
    assert.throws(() => verifierCredentials({ ...env, SVEGA_VERIFIER_SIGNING_KEY: signingKey }), {
      message: 'SVEGA_VERIFIER_SIGNING_KEY is required.',
    });
  }
});

test('invalid rosters report the setting without revealing the signing key', () => {
  const read = (roster?: string) => verifierCredentials({ ...env, SVEGA_AUTHORIZED_VERIFIERS: roster });
  assert.throws(() => read(), { message: 'SVEGA_AUTHORIZED_VERIFIERS is required.' });
  for (const roster of ['', 'Reviewer,', 'Reviewer, \t,Auditor']) {
    assert.throws(() => read(roster), { message: 'SVEGA_AUTHORIZED_VERIFIERS must not contain a blank entry.' });
  }
  assert.throws(() => read('Reviewer, Reviewer '), {
    message: 'SVEGA_AUTHORIZED_VERIFIERS must not contain a duplicate entry.',
  });
});

test('an omitted caller defaults to the trimmed record and leaves inputs intact', () => {
  const credentials = Object.freeze(verifierCredentials(env));
  Object.freeze(credentials.roster);
  assertReviewedVerifier(credentials, record);
  assertReviewedVerifier(credentials, record, 'Reviewer');
});

test('authorization checks the exact caller or the recorded verifier when omitted', () => {
  const credentials = verifierCredentials(env);
  for (const caller of ['', ' ', ' Reviewer ', 'reviewer', 'unknown']) {
    assert.throws(() => assertReviewedVerifier(credentials, record, caller), {
      message: `${caller} is not an authorized verifier.`,
    });
  }
  assert.throws(() => assertReviewedVerifier(credentials, { ...record, verifierId: ' unknown ' }), {
    message: 'unknown is not an authorized verifier.',
  });
});

test('a different authorized caller cannot replace the recorded verifier even by case', () => {
  const credentials = verifierCredentials({ ...env, SVEGA_AUTHORIZED_VERIFIERS: 'Reviewer,reviewer,Auditor' });
  for (const caller of ['Auditor', 'reviewer']) {
    assert.throws(() => assertReviewedVerifier(credentials, record, caller), {
      message: `${caller} is not the recorded verifier ${record.verifierId}.`,
    });
  }
});

test('an authorized verifier cannot review their own work regardless of owner case or padding', () => {
  const credentials = verifierCredentials(env);
  for (const ownerId of ['Reviewer', ' rEvIeWeR\t']) {
    assert.throws(() => assertReviewedVerifier(credentials, { ...record, ownerId }), {
      message: `The verifier must be independent of the owner ${ownerId}.`,
    });
  }
});
