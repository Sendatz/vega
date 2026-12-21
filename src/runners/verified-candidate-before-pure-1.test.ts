import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { issueVerifiedCandidate, type VerifiedCandidateOptions } from './verified-candidate.js';
import { fixture, type Driver } from './verified-candidate.test.fixture.js';

const approvedBefore = '{"state":"broken","extra":true}';

function withBefore(driver: Driver, before: string): Driver {
  return { ...driver, envTemplate: { ...driver.envTemplate, SVEGA_BEFORE_JSON: before } };
}

const expecting = (driver: Driver, expected: string, before?: string): Driver => ({
  ...driver,
  envTemplate: { SVEGA_EXPECTED_JSON: expected, ...(before === undefined ? {} : { SVEGA_BEFORE_JSON: before }) },
});

test('G4c declines before spawning without a usable approved before observation', async () => {
  const { options, driver, feature, spawnLog } = await fixture();
  const { scenario: _scenario, ...unscoped } = feature;
  const cases: readonly [Partial<VerifiedCandidateOptions>, RegExp][] = [
    [{ bug: true }, /approved before observation/],
    [{ drivers: [withBefore(driver, '{no')] }, /approved before observation/],
    [{ drivers: [withBefore(driver, '{"state":"fixed","extra":true}')] }, /approved before observation/],
    [{ bug: true, drivers: [withBefore(driver, approvedBefore)], featureMap: [unscoped] }, /named scenario/],
  ];
  for (const [change, reason] of cases) {
    const result = await issueVerifiedCandidate({ ...options, ...change });
    assert.match(result.reasons.join('\n'), reason);
    assert.equal(existsSync(spawnLog), false);
  }
});

test('G4e declines before spawning when an approved number cannot be compared exactly', async () => {
  const { options, driver, spawnLog } = await fixture();
  const exact = '{"extra":true,"state":"fixed"}';
  const cases: readonly [Driver, RegExp][] = [
    [expecting(driver, '{"id":9007199254740993}'), /expected JSON has a number that cannot be compared exactly/],
    [expecting(driver, '[[1e400]]'), /expected JSON has a number that cannot be compared exactly/],
    [expecting(driver, exact, '{"id":1e-400}'), /before observation has a number that cannot be compared exactly/],
  ];
  for (const [changed, reason] of cases) {
    const result = await issueVerifiedCandidate({ ...options, drivers: [changed] });
    assert.equal(result.valid, false, String(reason));
    assert.match(result.reasons.join('\n'), reason);
    assert.equal(result.receiptPath, undefined);
    assert.equal(existsSync(spawnLog), false, String(reason));
  }
});
