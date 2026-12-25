import test from 'node:test';
import { assertMaximumCheckoutAfterRefusals } from './git-linked-tree.test.fixture.js';

test('async linked checkout refuses oversized trees and then writes the maximum tree at the same path', async (t) => {
  await assertMaximumCheckoutAfterRefusals(t, 'async');
});
