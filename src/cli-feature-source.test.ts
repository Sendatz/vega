import assert from 'node:assert/strict';
import test from 'node:test';
import { assertExpectedSource } from './cli-feature-source.js';

const head = '0123456789abcdef0123456789abcdef01234567';
const event = { SVEGA_PR_NUMBER: '42', SVEGA_PR_HEAD_SHA: head };

test('accepts a canonical PR number and matching full SHA-1 or SHA-256 heads', () => {
  assertExpectedSource(event, 42, head, head);
  const sha256 = '0'.repeat(63) + '1';
  assertExpectedSource({ SVEGA_PR_NUMBER: '9007199254740991', SVEGA_PR_HEAD_SHA: sha256 }, Number.MAX_SAFE_INTEGER, sha256, sha256);
});

test('requires the exact decimal PR number from the event', () => {
  const error = { message: 'SVEGA_PR_NUMBER must be the canonical number of PR 42.' };
  assert.throws(() => assertExpectedSource({ SVEGA_PR_HEAD_SHA: head }, 42, head, head), error);
  for (const number of ['', '43', ' 42', '42\n', '+42', '042', '42.0', '4.2e1', '0x2a', '#42', '42suffix']) {
    assert.throws(() => assertExpectedSource({ ...event, SVEGA_PR_NUMBER: number }, 42, head, head), error, number);
  }
});

test('rejects invalid PR numbers even when the event matches', () => {
  for (const number of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN]) {
    const env = { ...event, SVEGA_PR_NUMBER: String(number) };
    assert.throws(() => assertExpectedSource(env, number, head, head), {
      message: 'SVEGA_PR_NUMBER must be a positive safe integer.',
    }, String(number));
  }
});

test('requires the event head even when checkout and review agree', () => {
  const error = { message: 'SVEGA_PR_HEAD_SHA is required.' };
  assert.throws(() => assertExpectedSource({ SVEGA_PR_NUMBER: '42' }, 42, head, head), error);
  assert.throws(() => assertExpectedSource({ ...event, SVEGA_PR_HEAD_SHA: '' }, 42, head, head), error);
});

test('rejects noncanonical or null event heads even if both supplied heads match', () => {
  for (const sha of [
    'HEAD', 'refs/heads/main', head.slice(0, 12), head.slice(1), head + '0', 'a'.repeat(63), 'a'.repeat(65),
    '0'.repeat(40), '0'.repeat(64), 'g'.repeat(40), head.replace('a', 'A'), ' ' + head, head + '\n',
  ]) {
    const env = { ...event, SVEGA_PR_HEAD_SHA: sha };
    assert.throws(() => assertExpectedSource(env, 42, sha, sha), {
      message: 'SVEGA_PR_HEAD_SHA must be a full nonzero commit object ID.',
    }, sha);
  }
});

test('distinguishes a stale checkout from a stale review without disclosing the event head', () => {
  for (const mismatch of ['f'.repeat(40), head.toUpperCase(), head.slice(0, 12), head + ' ']) {
    assert.throws(() => assertExpectedSource(event, 42, mismatch, head), {
      message: 'SVEGA_PR_HEAD_SHA does not match the checked out commit.',
    });
    assert.throws(() => assertExpectedSource(event, 42, head, mismatch), {
      message: 'SVEGA_PR_HEAD_SHA does not match the reviewed head.',
    });
  }
});
