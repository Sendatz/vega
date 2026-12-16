import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signReceiptDigest, verifyReceiptSignature } from './receipt-signature.js';
import * as ledger from './verdict-ledger.js';

const key = 'invented-sample-key';
const digest = 'a'.repeat(64);
const signature = 'd9dae1bb83ea78b5a8fae0f95eb5b821a6a2e8264d651b15931e65247b0e4d3a';

test('signs a fixed sample digest as lowercase hex HMAC-SHA256', () => {
  assert.equal(signReceiptDigest(digest, key), signature);
});

test('verdict ledger re-exports the same signing functions', () => {
  assert.equal(ledger.signReceiptDigest, signReceiptDigest);
  assert.equal(ledger.verifyReceiptSignature, verifyReceiptSignature);
});

test('accepts the matching signature in either hex case', () => {
  assert.equal(verifyReceiptSignature(digest, signature, key), true);
  assert.equal(verifyReceiptSignature(digest, signature.toUpperCase(), key), true);
});

test('rejects a wrong key or a wrong digest', () => {
  assert.equal(verifyReceiptSignature(digest, signature, 'invented-other-key'), false);
  assert.equal(verifyReceiptSignature('b'.repeat(64), signature, key), false);
});

test('rejects malformed or altered signatures', () => {
  const rejected = [
    '',
    signature.slice(0, -1),
    signature.slice(0, -2),
    `${signature}0`,
    `${signature}00`,
    `${signature}\n`,
    ` ${signature}`,
    `0x${signature}`,
    `${signature.slice(0, -1)}g`,
    `${signature.slice(0, -1)}b`,
    'z'.repeat(64),
  ];
  for (const candidate of rejected) {
    assert.equal(verifyReceiptSignature(digest, candidate, key), false, JSON.stringify(candidate));
  }
});
