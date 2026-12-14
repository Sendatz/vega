import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkVerifiedCandidate, issueVerifiedCandidate, type VerifiedCandidateOptions } from './verified-candidate.js';
import { fixture, git, signingKey, spawns, untrusted, type Feature } from './verified-candidate.test.fixture.js';

test('G3a declines before spawning when a required feature cannot be trusted or identified', async () => {
  const { options, spawnLog, feature, driver } = await fixture();
  const cases: readonly [string, Partial<VerifiedCandidateOptions>, RegExp][] = [
    ['no map', { featureMap: [] }, /No feature map/],
    ['optional only', { featureMap: [{ ...feature, required: false }] }, /No required feature covers: src\/app\.txt/],
    ['untrusted entry', { featureMap: [{ ...feature, origin: untrusted }] }, /app.*not trusted/],
    ['untrusted driver', { drivers: [{ ...driver, origin: untrusted }] }, /driver cli is not trusted/i],
    ['missing driver', { drivers: [] }, /exactly one driver/],
    ['ambiguous driver', { drivers: [driver, driver] }, /exactly one driver/],
    ['ambiguous feature', { featureMap: [feature, feature] }, /more than once/],
    ['blank feature id', { featureMap: [{ ...feature, id: ' ' }] }, /blank/],
    ['blank driver id', { featureMap: [{ ...feature, driverId: '' }] }, /blank/],
    ['blank scenario', { featureMap: [{ ...feature, scenario: ' ' }] }, /blank/],
    ['missing expected', { drivers: [{ ...driver, envTemplate: {} }] }, /expected JSON/],
    ['malformed expected', { drivers: [{ ...driver, envTemplate: { SVEGA_EXPECTED_JSON: '{no' } }] }, /expected JSON/],
  ];
  for (const [name, change, reason] of cases) {
    const result = await issueVerifiedCandidate({ ...options, ...change });
    assert.equal(result.valid, false, name);
    assert.match(result.reasons.join('\n'), reason, name);
    assert.equal(result.receiptPath, undefined, name);
    assert.equal(existsSync(spawnLog), false, name);
  }
});

test('G3a selects only required features touched by the change and reports uncovered paths', async () => {
  const { options, spawnLog, feature } = await fixture({ 'src/app.txt': 'fixed\n', 'README.md': 'changed\n' });
  const unrelated: Feature = { id: '', coveredFiles: ['docs'], driverId: '', required: true, origin: untrusted };
  const result = await issueVerifiedCandidate({ ...options, featureMap: [feature, unrelated] });
  assert.deepEqual(result.requiredFeatures, ['app']);
  assert.deepEqual(result.uncoveredPaths, ['README.md']);
  assert.deepEqual(result.reasons, ['No required feature covers: README.md']);
  assert.match(result.candidateTreeSha, /^[0-9a-f]{40}$/);
  assert.equal(existsSync(spawnLog), false);
});

test('G3a declines when the candidate checkout would select less than the reviewed change', async () => {
  const { options, spawnLog } = await fixture();
  const result = await issueVerifiedCandidate({ ...options, trunkSha: options.headSha });
  assert.match(result.reasons.join('\n'), /differ between the reviewed change and the candidate checkout/);
  assert.deepEqual(result.requiredFeatures, ['app']);
  assert.equal(existsSync(spawnLog), false);
});

test('O1 declines before spawning when the two diffs select different required features', async () => {
  const { options, root, spawnLog, feature, commit } = await fixture();
  const flag = (state: string): string => `${state}\n${'unchanged detail\n'.repeat(30)}`;
  const baseSha = await commit('main', { 'src/flag.txt': flag('off') });
  git(root, 'branch', 'topic');
  const headSha = await commit('topic', { 'src/flag.txt': flag('on') });
  git(root, 'checkout', '-q', 'main');
  await mkdir(join(root, 'lib'));
  git(root, 'mv', 'src/flag.txt', 'lib/flag.txt');
  const trunkSha = await commit('main', {});
  const both: Feature = { ...feature, coveredFiles: ['src', 'lib'] };
  for (const [id, path] of [['checkout-only', 'lib'], ['reviewed-only', 'src']] as const) {
    const featureMap = [both, { ...feature, id, coveredFiles: [path] }];
    const input = { ...options, baseSha, headSha, trunkSha, featureMap };
    for (const run of [issueVerifiedCandidate, checkVerifiedCandidate]) {
      const result = await run(input);
      assert.deepEqual(result.reasons, ['Required features differ between the reviewed change and the candidate checkout.'], id);
      assert.deepEqual(result.requiredFeatures, ['app', id]);
      assert.equal(existsSync(spawnLog), false, id);
    }
  }
});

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

test('G4a declines before spawning without a key, two identities, or a policy digest', async () => {
  const { options, spawnLog } = await fixture();
  const { signingKey: _key, ...keyless } = options;
  const cases: readonly [VerifiedCandidateOptions, RegExp][] = [
    [keyless, /signing key/],
    [{ ...options, signingKey: ' ' }, /signing key/],
    [{ ...options, verifierId: ' Builder ' }, /two named identities/],
    [{ ...options, ownerId: '' }, /two named identities/],
    [{ ...options, policyDigest: '' }, /policy digest/],
  ];
  for (const [input, reason] of cases) {
    const result = await issueVerifiedCandidate(input);
    assert.match(result.reasons.join('\n'), reason);
    assert.equal(existsSync(spawnLog), false);
  }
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
