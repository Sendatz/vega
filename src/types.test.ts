import assert from 'node:assert/strict';
import test from 'node:test';
import type { PackLayer, PolicyPackManifest, PstackState, StackId } from './types.js';

test('frozen contract types compile cleanly', () => {
  const stack: StackId = 'node-ts';
  const layer: PackLayer = 'product';
  const pstack: PstackState = { detected: true, enabled: true, mode: 'auto', source: 'default' };
  const pack: PolicyPackManifest = {
    version: 1,
    id: 'sample-pack',
    name: 'Sample Pack',
    scope: 'personal',
  };
  assert.equal(stack, 'node-ts');
  assert.equal(layer, 'product');
  assert.equal(pstack.enabled, true);
  assert.equal(pack.id, 'sample-pack');
});
