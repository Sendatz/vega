import assert from 'node:assert/strict';
import { readdir, rename, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { evaluateCandidate } from './candidate-evaluation.js';
import { fixture, requiredFeatures } from './candidate-evaluation.test.fixture.js';

test('a rejected outcome keeps the plan but discards its receipt and coverage', async (t) => {
  const { options, candidateTreeSha } = await fixture(t);
  const result = await evaluateCandidate(options, async () => ({
    reasons: ['receipt refused'], receiptPath: 'receipt.json',
  }));
  assert.deepEqual(result, {
    valid: false, candidateTreeSha, requiredFeatures, coveredFeatures: [],
    uncoveredPaths: [], reasons: ['receipt refused'],
  });
  assert.deepEqual(await readdir(options.cacheRoot), []);
});

test('a thrown callback keeps the known tree and plan and removes the checkout', async (t) => {
  const { options, candidateTreeSha } = await fixture(t);
  const result = await evaluateCandidate({ ...options, materialize: true }, async () => {
    throw new Error('observation failed');
  });
  assert.deepEqual(result, {
    valid: false, candidateTreeSha, requiredFeatures, coveredFeatures: [],
    uncoveredPaths: [], reasons: ['observation failed'],
  });
  assert.deepEqual(await readdir(options.cacheRoot), []);
});

test('a cleanup error invalidates a successful callback', { skip: process.platform === 'win32' }, async (t) => {
  const { options, candidateTreeSha } = await fixture(t);
  const result = await evaluateCandidate(options, async () => {
    await rename(options.cacheRoot, options.cacheRoot + '.moved');
    await writeFile(options.cacheRoot, 'replaced directory');
    return { reasons: [], receiptPath: 'receipt.json' };
  });
  const { reasons, ...scope } = result;
  assert.equal(reasons.length, 1);
  assert.match(reasons[0] ?? '', /ENOTDIR/);
  assert.deepEqual(scope, {
    valid: false, candidateTreeSha, requiredFeatures, coveredFeatures: [], uncoveredPaths: [],
  });
});
