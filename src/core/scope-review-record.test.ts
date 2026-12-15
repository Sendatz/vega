import assert from 'node:assert/strict';
import test from 'node:test';
import { recordScopeReview, scopeReviewApplies, type ScopeReviewTarget } from './scope-review-record.js';

const TARGET: ScopeReviewTarget = { baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), policyHash: '1'.repeat(64), maxDiffLines: 400 };

test('R1 exactly at the limit records nothing', () => {
  assert.equal(recordScopeReview(TARGET, 400), undefined);
});

test('R2 one line over the limit records base, head, rule hash, limit and measurement', () => {
  assert.deepEqual(recordScopeReview(TARGET, 401), { ...TARGET, changedLineCount: 401 });
});

test('R3 zero lines records nothing', () => {
  assert.equal(recordScopeReview(TARGET, 0), undefined);
});

test('R4 a two-line change against a one-line limit is recorded', () => {
  assert.deepEqual(recordScopeReview({ ...TARGET, maxDiffLines: 1 }, 2), { ...TARGET, maxDiffLines: 1, changedLineCount: 2 });
});

test('R5 only the five fields are recorded', () => {
  const wide = { ...TARGET, title: 'Add flag', changedFiles: ['a.ts'] };
  const record = recordScopeReview(wide, 401);
  assert.deepEqual(Object.keys(record ?? {}).sort(), ['baseSha', 'changedLineCount', 'headSha', 'maxDiffLines', 'policyHash']);
});

test('R6 values are kept verbatim', () => {
  const odd: ScopeReviewTarget = { baseSha: ' A1 ', headSha: 'B2', policyHash: 'Hash ', maxDiffLines: 7 };
  assert.deepEqual(recordScopeReview(odd, 8), { ...odd, changedLineCount: 8 });
});

test('R7 invalid numbers are rejected with the existing scope budget errors', () => {
  assert.throws(() => recordScopeReview({ ...TARGET, maxDiffLines: 0 }, 1), /maxDiffLines must be a positive safe integer, got 0/);
  assert.throws(() => recordScopeReview({ ...TARGET, maxDiffLines: 1.5 }, 1), /maxDiffLines must be a positive safe integer, got 1.5/);
  assert.throws(() => recordScopeReview(TARGET, -1), /changedLineCount must be a non-negative integer, got -1/);
  assert.throws(() => recordScopeReview(TARGET, 2.5), /changedLineCount must be a non-negative integer, got 2.5/);
});

test('R8 the line count is checked before the limit', () => {
  assert.throws(() => recordScopeReview({ ...TARGET, maxDiffLines: 0 }, -1), /changedLineCount must be a non-negative integer/);
});

test('R9 the largest limit is not exceeded by an equal count', () => {
  assert.equal(recordScopeReview({ ...TARGET, maxDiffLines: Number.MAX_SAFE_INTEGER }, Number.MAX_SAFE_INTEGER), undefined);
});

test('R10 a record applies only to the same base, head, rule hash and limit', () => {
  const record = recordScopeReview(TARGET, 401);
  assert.ok(record);
  assert.equal(scopeReviewApplies(record, TARGET), true);
  assert.equal(scopeReviewApplies(record, { ...TARGET, headSha: 'c'.repeat(40) }), false);
  assert.equal(scopeReviewApplies(record, { ...TARGET, baseSha: 'd'.repeat(40) }), false);
  assert.equal(scopeReviewApplies(record, { ...TARGET, policyHash: '2'.repeat(64) }), false);
  assert.equal(scopeReviewApplies(record, { ...TARGET, maxDiffLines: 401 }), false);
  assert.equal(scopeReviewApplies(record, { ...TARGET, maxDiffLines: 500 }), false);
});

test('R11 comparison is exact', () => {
  const record = recordScopeReview(TARGET, 401);
  assert.ok(record);
  assert.equal(scopeReviewApplies(record, { ...TARGET, headSha: 'B'.repeat(40) }), false);
  assert.equal(scopeReviewApplies(record, { ...TARGET, policyHash: ` ${TARGET.policyHash}` }), false);
});

test('R12 the measurement is not part of the match', () => {
  const record = recordScopeReview(TARGET, 401);
  assert.ok(record);
  const remeasured = { ...record, changedLineCount: 900 };
  assert.equal(scopeReviewApplies(record, remeasured), true);
});
