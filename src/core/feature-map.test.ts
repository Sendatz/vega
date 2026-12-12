import assert from 'node:assert/strict';
import test from 'node:test';
import type { FeatureMapEntry } from '../types.js';
import { selectMappedFeatures } from './feature-map.js';

const featureMap: readonly FeatureMapEntry[] = [
  {
    id: 'pay-capture',
    coveredFiles: ['src/pay'],
    driverId: 'web-checkout',
    scenario: 'capture a payment',
    required: true,
  },
  {
    id: 'checkout-order',
    coveredFiles: ['src/checkout/order.ts'],
    driverId: 'api-checkout',
  },
];

test('selectMappedFeatures uses exact file and directory-component matching', () => {
  const matched = selectMappedFeatures([
    'src/pay/retry.ts',
    'src/payment.ts',
    'src/checkout/order.ts',
    'src/checkout/order.ts.bak',
    'README.md',
  ], featureMap);

  assert.deepEqual(matched.map((entry) => entry.id), ['pay-capture', 'checkout-order']);
  assert.deepEqual(selectMappedFeatures(['src/payment.ts', 'docs/pay.md'], featureMap), []);
  assert.deepEqual(selectMappedFeatures([], featureMap), []);
});

test('selectMappedFeatures normalizes repository-relative separators before matching', () => {
  const normalizedMap: readonly FeatureMapEntry[] = [{
    id: 'nested-feature',
    coveredFiles: ['./src/Nested Feature'],
    driverId: 'cli-smoke',
  }];

  assert.deepEqual(
    selectMappedFeatures(['src\\Nested Feature\\cli.ts'], normalizedMap).map((entry) => entry.id),
    ['nested-feature'],
  );
});

test('selectMappedFeatures rejects drive-prefixed paths and keeps nested colon segments', () => {
  for (const path of ['C:secret', './C:secret']) {
    const driveMap: readonly FeatureMapEntry[] = [{ id: 'drive-feature', coveredFiles: [path], driverId: 'cli-smoke' }];
    assert.deepEqual(selectMappedFeatures([path], driveMap), []);
  }
  const nestedMap: readonly FeatureMapEntry[] = [{ id: 'colon-feature', coveredFiles: ['src/C:secret'], driverId: 'cli-smoke' }];
  assert.deepEqual(selectMappedFeatures(['src/C:secret'], nestedMap).map((entry) => entry.id), ['colon-feature']);
});
