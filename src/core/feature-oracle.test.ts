import assert from 'node:assert/strict';
import test from 'node:test';
import { featureOracle } from './feature-oracle.js';

const inexact = 'has a number that cannot be compared exactly; use a string.';
const expectedSyntax = 'Expected value in trusted policy is not valid JSON.';
const expectedNumber = `Expected value in trusted policy ${inexact}`;
const unnamed = 'A baseline run needs a named scenario.';
const missing = 'No approved before observation is fixed in trusted policy.';
const beforeSyntax = 'Approved before observation is not valid JSON.';
const beforeNumber = `Approved before observation ${inexact}`;
const equal = 'Approved before observation must differ from the expected value.';
const hiddenInexact = ['{"v":9007199254740993,"v":0}', '{"v":[1e400],"v":null}'];

test('returns the expected and approved before values of a baseline run', () => {
  assert.deepEqual(featureOracle('baseline', '{"total":2}', 'checkout', '{"total":1}'), {
    expected: { total: 2 }, before: { value: { total: 1 } },
  });
  assert.deepEqual(featureOracle('baseline', '[1,2]', 'checkout', '[2,1]'), {
    expected: [1, 2], before: { value: [2, 1] },
  });
});

test('keeps JSON null as a value', () => {
  assert.deepEqual(featureOracle('baseline', 'null', 'checkout', '0'), { expected: null, before: { value: 0 } });
  assert.deepEqual(featureOracle('baseline', '0', 'checkout', 'null'), { expected: 0, before: { value: null } });
  assert.deepEqual(featureOracle('change', 'null', undefined, undefined), { expected: null });
  assert.equal(featureOracle('baseline', 'null', 'checkout', 'null'), equal);
});

test('ignores the scenario and approved before value of a change run', () => {
  for (const beforeRaw of [undefined, '', '{no', '1e400', '{"total":2}', '{"total":1}']) {
    for (const scenario of [undefined, '', '  ', 'checkout']) {
      assert.deepEqual(featureOracle('change', '{"total":2}', scenario, beforeRaw), { expected: { total: 2 } });
    }
  }
});

test('rejects an invalid expected value before any baseline check', () => {
  for (const operation of ['baseline', 'change'] as const) {
    for (const raw of ['', ' \n\t', '{no', '01', 'NaN']) {
      assert.equal(featureOracle(operation, raw, undefined, undefined), expectedSyntax, raw);
    }
    for (const raw of ['9007199254740993', '1e400', '{"a":[1e-400]}', ...hiddenInexact]) {
      assert.equal(featureOracle(operation, raw, undefined, undefined), expectedNumber, raw);
    }
  }
});

test('requires a named scenario before reading the approved before value', () => {
  for (const scenario of [undefined, '', '   ', '\t\n']) {
    for (const beforeRaw of [undefined, '{no', '1e400', '2', '1']) {
      assert.equal(featureOracle('baseline', '2', scenario, beforeRaw), unnamed);
    }
  }
});

test('requires a valid approved before value', () => {
  assert.equal(featureOracle('baseline', '2', 'checkout', undefined), missing);
  for (const raw of ['', ' \n\t', '{no', '01', 'NaN']) {
    assert.equal(featureOracle('baseline', '2', 'checkout', raw), beforeSyntax, raw);
  }
  for (const raw of ['9007199254740993', '1e400', '{"a":[1e-400]}', ...hiddenInexact]) {
    assert.equal(featureOracle('baseline', '2', 'checkout', raw), beforeNumber, raw);
  }
});

test('rejects an approved before value equal to the expected value', () => {
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ['2', '2.0'],
    ['{"a":1,"b":[{"c":2,"d":3}]}', ' { "b" : [ { "d" : 3, "c" : 2 } ], "a" : 1 } '],
    ['{"2":"x","10":"y","__proto__":1}', '{"__proto__":1,"10":"y","2":"x"}'],
    ['{"v":0}', '{"v":1,"v":0}'],
  ];
  for (const [expectedRaw, beforeRaw] of pairs) {
    assert.equal(featureOracle('baseline', expectedRaw, 'checkout', beforeRaw), equal, beforeRaw);
  }
});
