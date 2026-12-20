import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { evaluateCandidate } from './candidate-evaluation.js';
import { feature, fixture, git, requiredFeatures, trusted } from './candidate-evaluation.test.fixture.js';

test('evaluates the merged checkout once and leaves a dirty caller untouched', async (t) => {
  const { options, candidateTreeSha } = await fixture(t);
  const { repoRoot, cacheRoot } = options;
  await writeFile(join(repoRoot, 'live.txt'), 'local edit\n');
  const before = git(repoRoot, 'status', '--porcelain');
  const index = await readFile(join(repoRoot, '.git', 'index'));
  const receiptPath = join(cacheRoot, 'receipt.json');
  let calls = 0;
  const result = await evaluateCandidate({ ...options, materialize: true }, async (candidate, plan) => {
    calls++;
    assert.deepEqual(plan.reasons, []);
    assert.deepEqual(plan.features.map(({ entry }) => entry.id), requiredFeatures);
    assert.equal(await readFile(join(candidate.repoRoot, 'live.txt'), 'utf8'), 'enabled\n');
    assert.equal(await readFile(join(candidate.repoRoot, 'new.txt'), 'utf8'), 'unchanged content\n');
    assert.equal(await readFile(join(candidate.repoRoot, 'trunk-only.txt'), 'utf8'), 'trunk\n');
    assert.equal(git(candidate.repoRoot, 'diff', '--name-status', '-M', options.trunkSha, candidate.candidateSha),
      'M\tlive.txt\nR100\told.txt\tnew.txt');
    return { reasons: [], receiptPath };
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, {
    valid: true, reasons: [], candidateTreeSha, receiptPath,
    requiredFeatures, coveredFeatures: requiredFeatures, uncoveredPaths: [],
  });
  assert.deepEqual(await readdir(cacheRoot), []);
  assert.deepEqual(await readFile(join(repoRoot, '.git', 'index')), index);
  assert.equal(git(repoRoot, 'status', '--porcelain'), before);
  assert.equal(git(repoRoot, 'rev-parse', 'HEAD'), options.trunkSha);
  assert.equal(await readFile(join(repoRoot, 'live.txt'), 'utf8'), 'local edit\n');
});

test('refuses different feature scopes and reports both names of a rename', async (t) => {
  const { options, candidateTreeSha } = await fixture(t);
  const featureMap = [feature('reviewed', 'flag.txt'), feature('checkout', 'live.txt')];
  let calls = 0;
  const result = await evaluateCandidate({ ...options, featureMap }, async () => {
    calls++;
    return { reasons: [] };
  });
  assert.equal(calls, 0);
  assert.deepEqual(result, {
    valid: false, candidateTreeSha, requiredFeatures: ['reviewed', 'checkout'], coveredFeatures: [],
    uncoveredPaths: ['new.txt', 'old.txt'],
    reasons: [
      'No required feature covers: new.txt, old.txt',
      'Required features differ between the reviewed change and the candidate checkout.',
    ],
  });
  assert.deepEqual(await readdir(options.cacheRoot), []);
});

test('an untrusted required feature prevents the callback even alongside a trusted feature', async (t) => {
  const { options, candidateTreeSha } = await fixture(t);
  const featureMap = [...options.featureMap, { ...feature('external', 'new.txt'), origin: { ...trusted, packId: 'external' } }];
  let calls = 0;
  const result = await evaluateCandidate({ ...options, featureMap }, async () => {
    calls++;
    return { reasons: [] };
  });
  assert.equal(calls, 0);
  assert.deepEqual(result, {
    valid: false, candidateTreeSha, requiredFeatures: [...requiredFeatures, 'external'], coveredFeatures: [],
    uncoveredPaths: [], reasons: ['Feature external comes from a pack that is not trusted.'],
  });
  assert.deepEqual(await readdir(options.cacheRoot), []);
});
