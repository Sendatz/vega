import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { issueVerifiedCandidate } from './verified-candidate.js';
import { fixture, git, signingKey, spawns } from './verified-candidate.test.fixture.js';

test('G3b runs selected drivers on the merged candidate without keys, oracles, or caller writes', async () => {
  const { options, root, spawnLog, commit } = await fixture();
  const trunkSha = await commit('main', { 'README.md': 'trunk moved\n' });
  const callerHead = git(root, 'rev-parse', 'HEAD');
  const result = await issueVerifiedCandidate({ ...options, trunkSha });
  assert.equal(result.valid, true, result.reasons.join(' '));
  const [run, ...others] = await spawns(spawnLog);
  assert.equal(others.length, 0);
  assert.equal(run?.state, 'fixed');
  const env = JSON.stringify(run?.env);
  assert.equal(env.includes(signingKey), false);
  assert.equal(Object.keys(run?.env ?? {}).some((name) => /EXPECTED|BEFORE/.test(name)), false);
  assert.equal(git(root, 'rev-parse', 'HEAD'), callerHead);
  assert.equal(git(root, 'status', '--porcelain', '--untracked-files=all'), '');
});

test('G3b declines when a selected driver does not observe the expected result', async () => {
  const { options, spawnLog } = await fixture({ 'src/app.txt': 'wrong\n' });
  const result = await issueVerifiedCandidate(options);
  assert.equal(result.valid, false);
  assert.match(result.reasons.join('\n'), /app: Observed JSON does not match the expected value/);
  assert.deepEqual(result.coveredFeatures, []);
  assert.equal(result.receiptPath, undefined);
  assert.equal((await spawns(spawnLog)).length, 1);
});

test('G4a issues a signed receipt under the external cache for the PR head', async () => {
  const { options, parent } = await fixture();
  const result = await issueVerifiedCandidate(options);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.valid, true);
  assert.deepEqual(result.coveredFeatures, ['app']);
  const receiptPath = join(parent, 'cache', 'verified-candidates', options.headSha, 'receipt.json');
  assert.equal(result.receiptPath, receiptPath);
  const serialized = await readFile(receiptPath, 'utf8');
  for (const secret of [signingKey, 'SVEGA_EXPECTED_JSON', parent]) assert.equal(serialized.includes(secret), false, secret);
  const stored = JSON.parse(serialized) as {
    receipt: { body: Record<string, unknown>; proof: { signature?: string } };
    observations: readonly { observed: string; artifacts: readonly { ref: string }[] }[];
  };
  assert.equal(stored.receipt.body['headSha'], options.headSha);
  assert.equal(stored.receipt.body['candidateTreeSha'], result.candidateTreeSha);
  assert.match(stored.receipt.proof.signature ?? '', /^[0-9a-f]{64}$/);
  const [observation] = stored.observations;
  const read = (ref: string): Promise<string> => readFile(join(dirname(receiptPath), ref), 'utf8');
  assert.equal(await read(observation?.observed ?? ''), '{"extra":true,"state":"fixed"}');
  assert.equal(await read(observation?.artifacts[0]?.ref ?? ''), 'screen: fixed');
});

test('G4a leaves no receipt for a head after a later failed run', async () => {
  const { options, driver } = await fixture();
  const first = await issueVerifiedCandidate(options);
  assert.equal(first.valid, true);
  const failing = { ...driver, envTemplate: { SVEGA_EXPECTED_JSON: '{"state":"other"}' } };
  const second = await issueVerifiedCandidate({ ...options, drivers: [failing] });
  assert.equal(second.valid, false);
  assert.equal(existsSync(first.receiptPath ?? ''), false);
});
