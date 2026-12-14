import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { FeatureMapEntry, VerifyDriverSpec } from '../types.js';
import { runFeatureBaseline, runFeatureDrivers, type FeatureDriverOptions } from './feature-driver.js';
import { featureDriverFixture, fixtureCommand } from './feature-driver.test.fixture.js';
import { baselineOf, failRetry, oracle, retryOptions } from './feature-retry.test.fixture.js';

for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_ATTR_NOSYSTEM = '1';
process.env.PATH = [dirname(process.execPath), process.env.PATH].join(delimiter);

const node = JSON.stringify(process.execPath);
const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
const singleFeature: readonly FeatureMapEntry[] = [{ id: 'f', coveredFiles: ['src/new'], driverId: 'd', required: true }];

async function runOne(t: TestContext, driver: VerifyDriverSpec, overrides: Partial<FeatureDriverOptions> = {}) {
  const report = await runFeatureDrivers({
    ...await featureDriverFixture(t),
    featureMap: singleFeature, drivers: [{ timeoutMs: 10_000, ...driver }],
    authorization: { trust: 'trusted', approvedDriverIds: ['d'] },
    expected: { f: '{"answer":"42"}' },
    ...overrides,
  });
  return { report, evidence: report.features[0] };
}

const observe = (raw: string): VerifyDriverSpec => ({
  id: 'd', kind: 'custom', exercise: `printf '%s' '${raw}' > "$SVEGA_OBSERVED_JSON"`,
});
const inexact = /cannot be compared exactly; use a string/;

test('numbers that cannot be compared exactly never match', async (t) => {
  const pairs: readonly (readonly [string, string])[] = [
    ['{"rate":0.1}', '{"rate":0.1000000000000000000001}'],
    ['{"id":null}', '{"id":1e400}'],
    ['[0]', '[1e-400]'],
  ];
  for (const [expected, observed] of pairs) {
    const { evidence } = await runOne(t, observe(observed), { expected: { f: expected } });
    assert.equal(evidence?.status, 'fail', observed);
    assert.match(evidence?.reasons.join('\n') ?? '', inexact, observed);
    assert.equal(evidence?.observed, undefined, observed);
  }
  for (const expected of ['{"id":9007199254740992}', '[1e400]']) {
    const { evidence } = await runOne(t, observe('null'), { expected: { f: expected } });
    assert.equal(evidence?.status, 'blocked', expected);
    assert.match(evidence?.reasons.join('\n') ?? '', inexact, expected);
    assert.deepEqual(evidence?.steps, {}, expected);
  }
  const collapsed = await runOne(t, observe('{"id":9007199254740993}'), { expected: { f: '{"id":9007199254740992}' } });
  assert.equal(collapsed.evidence?.status, 'blocked');
  const same = await runOne(t, observe('{"rate":0.100,"id":"9007199254740993","none":null}'), {
    expected: { f: '{"rate":1e-1,"id":"9007199254740993","none":null}' },
  });
  assert.equal(same.evidence?.status, 'pass', JSON.stringify(same.evidence?.reasons));
});

const emitBytes = (hex: string): string =>
  `${node} -e "require('fs').writeFileSync(process.env.SVEGA_OBSERVED_JSON, Buffer.from('${hex}', 'hex'))"`;

test('observed bytes that are not UTF-8 never match a genuine replacement character', async (t) => {
  const expected = { f: '"\\ufffd"' };
  const genuine = await runOne(t, { id: 'd', kind: 'custom', exercise: emitBytes('22efbfbd22') }, { expected });
  assert.equal(genuine.evidence?.status, 'pass', JSON.stringify(genuine.evidence?.reasons));
  for (const hex of ['22ff22', 'efbbbf22efbfbd22']) {
    const { evidence } = await runOne(t, { id: 'd', kind: 'custom', exercise: emitBytes(hex) }, { expected });
    assert.equal(evidence?.status, 'fail', hex);
    assert.match(evidence?.reasons.join('\n') ?? '', /Observed JSON is malformed/, hex);
    assert.equal(evidence?.observed, undefined, hex);
  }
  const before = { SVEGA_BEFORE_JSON: '"\\ufffd"' };
  const failing = (hex: string): Partial<VerifyDriverSpec> => ({ exercise: `${emitBytes(hex)}; exit 1`, envTemplate: before });
  assert.equal((await baselineOf(t, failing('22efbfbd22'))).evidence?.reproduced, true);
  const invalid = await baselineOf(t, failing('22ff22'));
  assert.equal(invalid.evidence?.reproduced, undefined);
  assert.match(invalid.evidence?.reasons.join('\n') ?? '', /Observed JSON is malformed/);
});

test('exercise cannot read the expected value from its environment', async (t) => {
  const driver: VerifyDriverSpec = {
    id: 'd', kind: 'custom', envTemplate: { SVEGA_EXPECTED_JSON: '{"leak":true}' },
    exercise: `${node} -e "require('fs').writeFileSync(process.env.SVEGA_OBSERVED_JSON, JSON.stringify(process.env.SVEGA_EXPECTED_JSON ?? null))"`,
  };
  const { evidence } = await runOne(t, driver, { expected: {} });
  assert.equal(evidence?.status, 'fail');
  assert.equal(evidence?.observed, null);
});

test('missing or malformed observations and exercise errors fail the feature and report', async (t) => {
  const missing = await runOne(t, { id: 'd', kind: 'custom', exercise: 'true' });
  assert.match(missing.evidence?.reasons.join('\n') ?? '', /did not write observed JSON/);
  const malformed = await runOne(t, observe('{oops'));
  assert.match(malformed.evidence?.reasons.join('\n') ?? '', /malformed/);
  const failing = await runOne(t, { id: 'd', kind: 'custom', exercise: 'echo boom >&2; exit 3' });
  assert.equal(failing.evidence?.steps.exercise?.exitCode, 3);
  assert.equal(failing.evidence?.steps.exercise?.stderrSha256, digest('boom\n'));
  for (const result of [missing, malformed, failing]) {
    assert.equal(result.evidence?.status, 'fail');
    assert.equal(result.report.status, 'fail');
  }
});

test('only the exercise step can produce the observation', async (t) => {
  const stale = await runOne(t, { id: 'd', kind: 'cli', diagnose: fixtureCommand('cli'), exercise: 'true' });
  assert.equal(stale.evidence?.status, 'fail');
  assert.deepEqual(stale.evidence?.reasons, ['Exercise did not write observed JSON.']);
  assert.equal(stale.evidence?.observed, undefined);
  const hidden = await runOne(t, {
    id: 'd', kind: 'cli', exercise: fixtureCommand('cli'), envTemplate: { SVEGA_OBSERVED_JSON: '/nonexistent' },
    diagnose: 'test -z "$SVEGA_OBSERVED_JSON"', teardown: 'test -z "$SVEGA_OBSERVED_JSON"',
  });
  assert.equal(hidden.evidence?.status, 'pass', JSON.stringify(hidden.evidence?.reasons));
});

test('a baseline needs exactly comparable expected, before, and observed numbers', async (t) => {
  const unsafe = '{"retry":9007199254740993}';
  const cases: readonly (readonly [Partial<VerifyDriverSpec>, Partial<FeatureDriverOptions>])[] = [
    [{}, { expected: { f: unsafe } }],
    [{ envTemplate: { SVEGA_BEFORE_JSON: unsafe } }, {}],
  ];
  for (const [driver, overrides] of cases) {
    const { evidence } = await baselineOf(t, driver, overrides);
    assert.equal(evidence?.status, 'blocked');
    assert.match(evidence?.reasons.join('\n') ?? '', inexact);
    assert.deepEqual(evidence?.steps, {});
  }
  const rounded = await baselineOf(t, {
    exercise: `printf '{"retry":3.0000000000000000001}' > "$SVEGA_OBSERVED_JSON"; exit 1`,
  });
  assert.match(rounded.evidence?.reasons.join('\n') ?? '', inexact);
  assert.equal(rounded.evidence?.reproduced, undefined);
});

async function assertIsolatedSteps(run: FeatureDriverOptions) {
  const before = await runFeatureBaseline(run);
  const after = await runFeatureDrivers(run);
  assert.equal(before.features[0]?.reproduced, true, JSON.stringify(before.features[0]?.reasons));
  assert.equal(after.status, 'pass', JSON.stringify(after.features[0]?.reasons));
  for (const report of [before, after]) {
    const [feature] = report.features;
    assert.ok(feature?.workdir && feature.steps.start);
    assert.equal(feature.steps.diagnose?.exitCode, 0);
    assert.equal(feature.steps.teardown?.exitCode, 0);
    const pid = Number(await readFile(join(feature.workdir, 'tmp', 'service.pid'), 'utf8'));
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
}

test('no subprocess sees either oracle in either operation', async (t) => {
  const hidden = 'test -z "$SVEGA_BEFORE_JSON$SVEGA_EXPECTED_JSON"';
  const envTemplate = { ...oracle, SVEGA_EXPECTED_JSON: '{"retry":5}' };
  const run = await retryOptions(t, {
    envTemplate, start: `${hidden} || exit 9; echo $$ > "$SVEGA_TMP_DIR/service.pid"; exec sleep 30`,
    diagnose: `${hidden} && test -s "$SVEGA_TMP_DIR/service.pid"`, teardown: hidden,
    exercise: `${hidden} || exit 9; ${failRetry}`,
  }, { expected: {} });
  await assertIsolatedSteps(run);
});

test('no subprocess receives a signing key from a trusted template in either operation', async (t) => {
  const hidden = 'test -z "$SVEGA_SIGNING_KEY$SVEGA_VERIFIER_SIGNING_KEY$SVEGA_ROOT_SIGNING_KEY$SVEGA_BEFORE_JSON$SVEGA_EXPECTED_JSON"'
    + ' && test "$FIXTURE_ORDINARY" = kept';
  const unobserved = `${hidden} && test -z "$SVEGA_OBSERVED_JSON"`;
  const envTemplate = {
    ...oracle, SVEGA_EXPECTED_JSON: '{"retry":5}', FIXTURE_ORDINARY: 'kept', SVEGA_OBSERVED_JSON: '/nonexistent',
    SVEGA_SIGNING_KEY: 'inert-test-marker', SVEGA_VERIFIER_SIGNING_KEY: 'inert-test-marker',
    SVEGA_ROOT_SIGNING_KEY: 'inert-test-marker',
  };
  const run = await retryOptions(t, {
    envTemplate, start: `${unobserved} && ${fixtureCommand('serve')}`, diagnose: `${unobserved} && ${fixtureCommand('probe')}`,
    teardown: `${unobserved} && ${fixtureCommand('teardown')}`,
    exercise: `${hidden} && test "$SVEGA_OBSERVED_JSON" = "$SVEGA_EVIDENCE_DIR/observed.json" || exit 9; ${failRetry}`,
  }, { expected: {} });
  await assertIsolatedSteps(run);
});
