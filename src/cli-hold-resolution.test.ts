import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHoldResolution } from './cli-hold-resolution.js';

const id = 'a'.repeat(64);
const digest = `sha256:${'b'.repeat(64)}`;
const base = ['resolve-hold', id, '--by', 'reviewer-1', '--reason', 'verified recovery', '--recheck-ref', digest] as const;

test('parses explicit hold resolutions and preserves accepted values', () => {
  assert.deepEqual(parseHoldResolution(base), {
    id,
    operator: 'reviewer-1',
    reason: 'verified recovery',
    recheckRef: digest,
  });
  assert.deepEqual(parseHoldResolution([
    '--json', '--home=/tmp/home', 'resolve-hold', id, '--recheck-ref=https://example.com/evidence/42',
    '--cwd', '/tmp/project', '--reason=checks passed with evidence', '--by=Reviewer-1',
  ]), {
    id,
    operator: 'Reviewer-1',
    reason: 'checks passed with evidence',
    recheckRef: 'https://example.com/evidence/42',
  });
  assert.deepEqual(parseHoldResolution(['resolve-hold', id, '--by', 'alice', '--reason', 'ok', '--recheck-ref', 'https://example.com/path?q=1']), {
    id,
    operator: 'alice',
    reason: 'ok',
    recheckRef: 'https://example.com/path?q=1',
  });
  const benignQuery = 'https://example.com/path?tokenization=ok&author=docs#section=tokenization';
  assert.equal(parseHoldResolution(['resolve-hold', id, '--by', 'alice', '--reason', 'ok', '--recheck-ref', benignQuery]).recheckRef, benignQuery);
  const signatureAnchor = 'https://evidence.example.test/log#signature';
  assert.equal(parseHoldResolution(['resolve-hold', id, '--by', 'alice', '--reason', 'ok', '--recheck-ref', signatureAnchor]).recheckRef, signatureAnchor);
  for (const ref of [
    'https://example.com/log/%70roof',
    'https://example.com/log/%E6%A4%9C%E6%9F%BB',
  ]) {
    assert.equal(parseHoldResolution(['resolve-hold', id, '--by', 'alice', '--reason', 'ok', '--recheck-ref', ref]).recheckRef, ref);
  }
});

test('rejects invalid actions, IDs, options, duplicates, and positional extras', () => {
  const valid = [...base];
  const invalid: string[][] = [
    [],
    ['resolve-hold', 'a'.repeat(63), ...valid.slice(2)],
    ['resolve-hold', '0'.repeat(64), ...valid.slice(2)],
    ['resolve-hold', 'A'.repeat(64), ...valid.slice(2)],
    ['resolve-hold', new String(id), ...valid.slice(2)] as unknown as string[],
    ['resolve-hold', [id], ...valid.slice(2)] as unknown as string[],
    ['resolve-hold', { toString: () => id }, ...valid.slice(2)] as unknown as string[],
    ['close-hold', id, ...valid.slice(2)],
    ['resolve-hold', id, id, ...valid.slice(2)],
    ['resolve-hold', id, ...valid.slice(2), 'extra'],
    ['resolve-hold', id, '--by', 'alice', '--reason', 'ok'],
    ['resolve-hold', id, '--by', 'alice', '--reason', 'ok', '--recheck-ref', digest, '--unknown'],
    ['resolve-hold', id, '--by', 'alice', '--reason', 'ok', '--recheck-ref', digest, '--'],
    ['resolve-hold', id, '--by', 'alice', '--by', 'bob', '--reason', 'ok', '--recheck-ref', digest],
    ['resolve-hold', id, '--by', 'alice', '--reason', 'ok', '--reason', 'again', '--recheck-ref', digest],
    ['resolve-hold', id, '--by', 'alice', '--reason', 'ok', '--recheck-ref', digest, '--recheck-ref', digest],
    ['resolve-hold', id, '--by', 'alice', '--reason', 'ok', '--recheck-ref', digest, '--home', '/a', '--home', '/b'],
    ['resolve-hold', id, '--by', 'alice', '--reason', 'ok', '--recheck-ref', digest, '--cwd', '/a', '--cwd', '/b'],
    ['resolve-hold', id, '--by', 'alice', '--reason', 'ok', '--recheck-ref', digest, '--json', '--json'],
    ['resolve-hold', id, '--by', '-alice', '--reason', 'ok', '--recheck-ref', digest],
    ['resolve-hold', id, '--by', 'alice smith', '--reason', 'ok', '--recheck-ref', digest],
    ['resolve-hold', id, '--by', ' alice', '--reason', 'ok', '--recheck-ref', digest],
    ['resolve-hold', id, '--by', 'alice', '--reason', ' ', '--recheck-ref', digest],
    ['resolve-hold', id, '--by', 'alice', '--reason', 'ok ', '--recheck-ref', digest],
    ['resolve-hold', id, '--by', 'alice', '--reason', 'bad\u0001reason', '--recheck-ref', digest],
    ['resolve-hold', id, '--by', 'alice', '--reason', 'bad\u0085reason', '--recheck-ref', digest],
    ['resolve-hold', id, '--by', 'alice', '--reason', 'ok', '--recheck-ref', ' sha256:' + 'b'.repeat(64)],
    ['resolve-hold', id, '--by', 'alice', '--reason', 'ok', '--recheck-ref', 'sha256:' + '0'.repeat(64)],
  ];
  for (const tokens of invalid) assert.throws(() => parseHoldResolution(tokens));
});

test('rejects malformed and credential-bearing HTTPS evidence references', () => {
  const invalidRefs = [
    'http://example.com/path',
    'https://example.com',
    'https:///path',
    'https://user@example.com/path',
    'https://example.com/path?token=secret',
    'https://example.com/path?access_token=secret',
    'https://example.com/path?key=secret',
    'https://example.com/a b',
    'https://example.com/path%0A',
    'https://example.com/%7F',
    'https://example.com/%C2%85',
    'https://example.com/%zz',
    'https://example.com/%',
    'https://example.com/%2e%2e/secret',
    'https://example.com:443/path',
    'https://127.0.0.1/path?token=secret',
    'https://[::1]/path?access_token=secret',
    'https://example.com/path?to%6Ben=secret',
    'https://example.com/path?x=ok&token=secret',
    'https://example.com/path?x=%0A',
    'https://example.com/path#access_token=secret',
    'https://example.com/log#signature=SYNTHETIC_REF',
  ];
  for (const ref of invalidRefs) {
    assert.throws(() => parseHoldResolution(['resolve-hold', id, '--by', 'alice', '--reason', 'ok', '--recheck-ref', ref]));
  }
});

test('uses generic errors that do not disclose the reason or reference', () => {
  const reason = 'PRIVATE_REASON_SAMPLE';
  const ref = 'https://example.com/path?token=PRIVATE_REFERENCE_SAMPLE';
  assert.throws(
    () => parseHoldResolution(['resolve-hold', id, '--by', 'alice', '--reason', reason, '--recheck-ref', ref]),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(reason), false);
      assert.equal(error.message.includes(ref), false);
      assert.equal(error.message.includes('PRIVATE_REFERENCE_SAMPLE'), false);
      return true;
    },
  );
});
