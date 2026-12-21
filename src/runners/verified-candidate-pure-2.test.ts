import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { issueVerifiedCandidate, type VerifiedCandidateOptions } from './verified-candidate.js';
import { fixture, untrusted, type Feature } from './verified-candidate.test.fixture.js';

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
