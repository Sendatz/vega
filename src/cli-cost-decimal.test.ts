import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCostUsd } from './cli-cost-decimal.js';

const invalidCost = new Error('--cost-usd must be a plain nonnegative decimal within range');

test('parseCostUsd preserves integer zeros and ignores insignificant fractional zeros', () => {
  for (const [value, expected] of [
    ['0', 0], ['0.0', 0], ['0.000', 0], ['0.1', 0.1], ['0.50', 0.5], ['10.00', 10], ['100', 100],
    ['9007199254740991', Number.MAX_SAFE_INTEGER], ['9007199254740991.00', Number.MAX_SAFE_INTEGER],
  ] as const) {
    assert.equal(parseCostUsd(value), expected, value);
  }
});

test('parseCostUsd accepts the plain spelling of tiny numbers down to the smallest subnormal', () => {
  for (const [value, expected] of [
    ['0.000001', 1e-6], ['0.0000009999999999999997', 9.999999999999997e-7],
    ['0.0000001', 1e-7], ['0.000000150', 1.5e-7], [`0.${'0'.repeat(323)}5`, Number.MIN_VALUE],
  ] as const) {
    assert.equal(parseCostUsd(value), expected, value);
  }
});

test('parseCostUsd rejects non-decimal syntax, whitespace, signs and leading zeros', () => {
  for (const value of [
    '', ' ', ' 1', '1 ', '1\n', '1e3', '1e-7', '0x10', '.5', '1.', '+1', '-1', '-0', '+0', 'NaN', 'Infinity',
    '007', '00', '00.0', '01.50',
  ]) {
    assert.throws(() => parseCostUsd(value), invalidCost, JSON.stringify(value));
  }
});

test('parseCostUsd rejects out-of-range costs and decimals that lose precision', () => {
  for (const value of [
    '9007199254740992', '9007199254740991.1', '9'.repeat(400), `0.${'0'.repeat(400)}1`,
    '0.1000000000000000000001', '1.00000000000000001', '0.0000009999999999999999',
    `0.${'0'.repeat(323)}4`,
  ]) {
    assert.throws(() => parseCostUsd(value), invalidCost, value);
  }
});

test('parseCostUsd distinguishes trailing zeros from a significant digit after a long zero run', () => {
  const zeros = '0'.repeat(100_000);
  assert.equal(parseCostUsd(`10.25${zeros}`), 10.25);
  assert.throws(() => parseCostUsd(`10.25${zeros}1`), invalidCost);
});
