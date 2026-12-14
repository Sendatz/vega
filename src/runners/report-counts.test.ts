import assert from 'node:assert/strict';
import test from 'node:test';
import {
  completeTapCounts,
  hasTapFrame,
  integer,
  isTapCountKey,
  nextTapKey,
  type TapCountKey,
  type TapDraft,
} from './report-counts.js';

const MAX = Number.MAX_SAFE_INTEGER;

const DRAFT = { tests: 10, suites: 2, pass: 4, fail: 1, cancelled: 2, skipped: 2, todo: 1 };

const EMPTY = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };

const KEYS: readonly TapCountKey[] = ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];

test('integer reads digit strings up to the safe integer limit', () => {
  assert.equal(integer('0'), 0);
  assert.equal(integer('007'), 7);
  assert.equal(integer(String(MAX)), MAX);
});

test('integer rejects a missing, unsafe or non-digit value', () => {
  const rejected = [
    undefined, '', ' ', ' 1', '1 ', '1\n', '-1', '-0', '+1', '1.5', '1.0', '1e3', '0x10', '1_000', '12abc', 'abc12',
    'NaN', 'Infinity', '١', String(2n ** 53n), '9'.repeat(400),
  ];
  for (const value of rejected) assert.equal(integer(value), undefined, JSON.stringify(value));
});

test('count keys are the six Node summary keys', () => {
  for (const key of KEYS) assert.equal(isTapCountKey(key), true, key);
  for (const key of ['', 'suites', 'Tests', 'passed', 'duration_ms', 'toString']) {
    assert.equal(isTapCountKey(key), false, key);
  }
});

test('the next key follows the order Node prints', () => {
  let draft: TapDraft = {};
  for (const key of KEYS) {
    assert.equal(nextTapKey(draft), key);
    draft = { ...draft, [key]: 0 };
  }
  assert.equal(nextTapKey(draft), undefined);
});

test('the next key is the earliest missing one when keys arrive out of order', () => {
  assert.equal(nextTapKey({ pass: 1, todo: 0 }), 'tests');
  assert.equal(nextTapKey({ tests: 1, fail: 0 }), 'pass');
  assert.equal(nextTapKey({ tests: 1, pass: 1, fail: 0, skipped: 0 }), 'cancelled');
});

test('complete counts combine skip with todo and keep failure apart from cancellation', () => {
  assert.deepEqual(completeTapCounts(DRAFT), { total: 10, passed: 4, failed: 1, skipped: 3, cancelled: 2 });
});

test('a run with zero tests is complete', () => {
  assert.deepEqual(completeTapCounts(EMPTY), { total: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0 });
});

test('counts with any missing key are incomplete, while suites are optional', () => {
  for (const key of KEYS) {
    const draft: Partial<Record<TapCountKey, number>> = { ...EMPTY };
    delete draft[key];
    assert.equal(completeTapCounts(draft), undefined, key);
  }
});

test('totals that disagree with the categories are rejected', () => {
  assert.equal(completeTapCounts({ ...DRAFT, tests: 9 }), undefined);
  assert.equal(completeTapCounts({ ...DRAFT, tests: 11 }), undefined);
});

test('counts at the safe integer limit are accepted', () => {
  assert.deepEqual(completeTapCounts({ ...EMPTY, tests: MAX, pass: MAX - 1, todo: 1, suites: MAX }), {
    total: MAX, passed: MAX - 1, failed: 0, skipped: 1, cancelled: 0,
  });
  assert.equal(completeTapCounts({ ...EMPTY, tests: MAX, pass: MAX, fail: 1 }), undefined);
});

const INVALID_WITH_AGREEING_TOTALS: Readonly<Record<string, TapDraft>> = {
  'negative categories': { ...EMPTY, pass: 1, fail: -1 },
  'a negative total': { ...EMPTY, tests: -1, pass: -1 },
  'a negative skip offset by todo': { ...EMPTY, skipped: -1, todo: 1 },
  'fractional categories': { ...EMPTY, tests: 1, pass: 0.5, fail: 0.5 },
  'a fractional total': { ...EMPTY, tests: 1.5, pass: 1.5 },
  'an unsafe total': { ...EMPTY, tests: MAX + 1, pass: MAX + 1 },
  'infinite counts': { ...EMPTY, tests: Infinity, pass: Infinity },
  'negative suites': { ...EMPTY, suites: -1 },
  'fractional suites': { ...EMPTY, suites: 0.5 },
  'unsafe suites': { ...EMPTY, suites: MAX + 1 },
  'suites that are not a number': { ...EMPTY, suites: NaN },
};

for (const [name, draft] of Object.entries(INVALID_WITH_AGREEING_TOTALS)) {
  test(`counts are rejected for ${name}`, () => {
    assert.equal(completeTapCounts(draft), undefined);
  });
}

test('a TAP frame needs the version 13 line and a plan', () => {
  assert.equal(hasTapFrame('TAP version 13\nok 1 - a\n1..1\n'), true);
  assert.equal(hasTapFrame('TAP version 13\n1..0\n'), true);
  assert.equal(hasTapFrame('TAP version 13\nok 1 - a\n'), false);
  assert.equal(hasTapFrame('ok 1 - a\n1..1\n'), false);
  assert.equal(hasTapFrame('TAP version 14\n1..1\n'), false);
  assert.equal(hasTapFrame(''), false);
});

test('a TAP frame may follow an npm banner but no other preamble', () => {
  const frame = 'TAP version 13\n1..1\n';
  assert.equal(hasTapFrame(`\n> pkg@1.0.0 test\n> node --test\n\n${frame}`), true);
  assert.equal(hasTapFrame(`starting tests\n${frame}`), false);
  assert.equal(hasTapFrame(`> a single quoted line\n${frame}`), false);
  assert.equal(hasTapFrame(`building\n> pkg@1.0.0 test\n> node --test\n${frame}`), false);
});
