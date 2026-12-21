import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { issueVerifiedCandidate, type VerifiedCandidateOptions } from './verified-candidate.js';
import { fixture, untrusted } from './verified-candidate.test.fixture.js';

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
