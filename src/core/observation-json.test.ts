import assert from 'node:assert/strict';
import test from 'node:test';
import { parseObservationJson } from './observation-json.js';

test('keeps numbers that survive a round trip, string ids, and null', () => {
  const accepted = [
    '0', '-0', '0.0', '0e999999999999', '2', '2.0', '-42', '0.1', '1e-1', '0.100', '-0.5', '1E+2', '1.5e-7',
    '0.30000000000000004', '9007199254740991', '-9007199254740991', '5e-324', 'null', 'true',
    '"9007199254740993"', '"1e400"', '{"id":"12345678901234567890","items":[1,{"rate":0.25}]}',
  ];
  for (const raw of accepted) {
    assert.deepEqual(parseObservationJson(raw), { ok: true, value: JSON.parse(raw) as unknown }, raw);
  }
});

test('rejects numbers that cannot be compared exactly, at any depth', () => {
  const rejected = [
    '9007199254740992', '9007199254740993', '-9007199254740993', '9007199254740992.0', '1e21',
    '1e400', '-1e400', '1e999999999999999999999', '1e-400', '1e-999999999999999999999', '3e-324',
    '0.1000000000000000055511151231257827', '1.0000000000000000001', '9007199254740990.5',
    '{"id":9007199254740993}', '[[{"deep":[1,1e400]}]]', '{"__proto__":1e400}',
  ];
  for (const raw of rejected) {
    assert.deepEqual(parseObservationJson(raw), { ok: false, problem: 'number' }, raw);
  }
});

test('reports text that is not JSON', () => {
  for (const raw of ['', '{no', '01', 'Infinity', 'NaN']) {
    assert.deepEqual(parseObservationJson(raw), { ok: false, problem: 'syntax' }, raw);
  }
});

test('rejects inexact numbers in members that a later duplicate key overwrites', () => {
  const rejected = [
    '{"v":9007199254740993,"v":0}', '{"v":1e400,"v":0}', '{"v":-1e400,"v":0}', '{"v":1e-400,"v":0}',
    '{"v":0.1000000000000000055511151231257827,"v":0}', '{"v":{"id":9007199254740993},"v":0}',
    '{"v":[1,1e400],"v":null}', '{"series":[{"v":1e400,"v":0}]}', '{"a":1e400,"\\u0061":0}',
    '{"v":1e400,"v":"0"}', '{"\\\\":"\\"","v":1e400,"v":0}',
  ];
  for (const raw of rejected) {
    assert.deepEqual(parseObservationJson(raw), { ok: false, problem: 'number' }, raw);
  }
});

test('accepts repeated keys and number-like text inside strings', () => {
  const long = `"${'9007199254740993 1e400 '.repeat(50_000)}"`;
  const accepted = [
    '{"v":42,"v":0}', '{"v":{"id":1},"v":0.5}', '{"a":1,"\\u0061":2}', long,
    '{"9007199254740993":1,"1e400":"1e400"}', '["\\"1e400","\\\\",2,"\\\\\\"1e400"]',
    ' \t\r\n[ -1.5e-7 , 1E+2 , true , false , null ] ',
  ];
  for (const raw of accepted) {
    assert.deepEqual(parseObservationJson(raw), { ok: true, value: JSON.parse(raw) as unknown }, raw.slice(0, 80));
  }
});

test('reports a syntax problem ahead of a number problem', () => {
  for (const raw of ['{"v":1e400', '[1e400,]', '"1e400', '{"v":1e400,"v":01}']) {
    assert.deepEqual(parseObservationJson(raw), { ok: false, problem: 'syntax' }, raw);
  }
});

test('rejects nesting too deep for the recursive comparison of observations', () => {
  const nested = (depth: number): string => `${'['.repeat(depth)}1${']'.repeat(depth)}`;
  assert.deepEqual(parseObservationJson(nested(100_000)), { ok: false, problem: 'syntax' });
  assert.deepEqual(parseObservationJson(nested(100)), { ok: true, value: JSON.parse(nested(100)) as unknown });
});
