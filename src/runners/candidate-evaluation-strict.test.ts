import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { evaluateCandidate } from './candidate-evaluation.js';
import { feature, fixture } from './candidate-evaluation.test.fixture.js';

test('a failure before the snapshot returns empty scope without calling use or creating a cache', async (t) => {
  const { options } = await fixture(t);
  let calls = 0;
  const result = await evaluateCandidate({ ...options, headSha: 'HEAD' }, async () => {
    calls++;
    return { reasons: [] };
  });
  assert.equal(calls, 0);
  assert.deepEqual(result, {
    valid: false, candidateTreeSha: '', requiredFeatures: [], coveredFeatures: [], uncoveredPaths: [],
    reasons: ['Expected a full lowercase commit ID: HEAD'],
  });
  assert.equal(existsSync(options.cacheRoot), false);
});

test('strict evaluation rejects before the snapshot without calling use', async (t) => {
  const { options } = await fixture(t);
  let calls = 0;
  await assert.rejects(
    evaluateCandidate(
      { ...options, headSha: 'HEAD' },
      async () => {
        calls++;
        return { reasons: [], receiptPath: 'receipt.json' };
      },
      'throw',
    ),
    (error: unknown) => error instanceof Error,
  );
  assert.equal(calls, 0);
  assert.equal(existsSync(options.cacheRoot), false);
});

test('strict evaluation propagates Git failures before calling use', async (t) => {
  const { options } = await fixture(t);
  let calls = 0;
  await assert.rejects(
    evaluateCandidate({ ...options, repoRoot: options.cacheRoot }, async () => {
      calls++;
      return { reasons: [], receiptPath: 'receipt.json' };
    }, 'throw'),
    (error: unknown) => error instanceof Error,
  );
  assert.equal(calls, 0);
});

test('strict evaluation preserves callback error identity', async (t) => {
  const { options } = await fixture(t);
  const failure = new Error('callback failed');
  await assert.rejects(
    evaluateCandidate(
      { ...options, materialize: true },
      async () => {
        throw failure;
      },
      'throw',
    ),
    (error: unknown) => error === failure,
  );
  assert.deepEqual(await readdir(options.cacheRoot), []);
});

test('strict evaluation rejects cleanup errors after a valid receipt on a non-empty checkout', { skip: process.platform === 'win32' }, async (t) => {
  const { options } = await fixture(t);
  await assert.rejects(
    evaluateCandidate(
      { ...options, materialize: true },
      async (candidate) => {
        assert.equal(await readFile(join(candidate.repoRoot, 'live.txt'), 'utf8'), 'enabled\n');
        await rename(options.cacheRoot, options.cacheRoot + '.moved');
        await writeFile(options.cacheRoot, 'replaced directory');
        return { reasons: [], receiptPath: 'receipt.json' };
      },
      'throw',
    ),
    (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOTDIR',
  );
});

test('strict evaluation keeps plan denials and accepts valid outcomes', async (t) => {
  const { options, candidateTreeSha } = await fixture(t);
  const denied = await evaluateCandidate(
    { ...options, featureMap: [feature('reviewed', 'flag.txt'), feature('checkout', 'live.txt')] },
    async () => ({ reasons: [], receiptPath: 'receipt.json' }),
    'throw',
  );
  assert.deepEqual(denied, {
    valid: false, candidateTreeSha, requiredFeatures: ['reviewed', 'checkout'], coveredFeatures: [],
    uncoveredPaths: ['new.txt', 'old.txt'],
    reasons: [
      'No required feature covers: new.txt, old.txt',
      'Required features differ between the reviewed change and the candidate checkout.',
    ],
  });
  const accepted = await evaluateCandidate(
    options,
    async () => ({ reasons: [], receiptPath: 'receipt.json' }),
    'throw',
  );
  assert.equal(accepted.valid, true);
  assert.deepEqual(accepted.reasons, []);
  assert.equal(accepted.receiptPath, 'receipt.json');
});
