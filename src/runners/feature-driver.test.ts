import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import {
  changedPathsWithPreviousNames, runFeatureBaseline, runFeatureDrivers,
} from './feature-driver.js';
import { changedPaths, entry, fixture, setupFeatureDriverCoreEnv } from './feature-driver-core.test.fixture.js';

setupFeatureDriverCoreEnv();

test('change and baseline exercise the pinned revisions and report a reproduction as a failure', async (t) => {
  const { options, summary, calls } = await fixture(t);
  assert.deepEqual(await changedPathsWithPreviousNames(options.repoRoot, summary.baseSha, summary.headSha), changedPaths);

  const change = await runFeatureDrivers(options);
  const baseline = await runFeatureBaseline(options);
  for (const report of [change, baseline]) {
    const { status, features, runDir, ...scope } = report;
    assert.deepEqual(scope, summary);
    assert.ok(runDir);
    assert.equal(dirname(runDir), options.cacheRoot);
    assert.equal(features.length, 1);
    const [feature] = features;
    assert.ok(feature);
    const before = report === baseline;
    assert.equal(status, before ? 'fail' : 'pass');
    assert.equal(feature.status, status);
    assert.equal(feature.expected, true);
    assert.equal(feature.observed, !before);
    assert.equal(feature.steps.exercise?.exitCode, before ? 1 : 0);
    assert.deepEqual(feature.reasons, before ? ['Exercise exited with 1: disabled'] : []);
    assert.equal(feature.reproduced, before ? true : undefined);
  }
  assert.notEqual(change.runDir, baseline.runDir);
  assert.equal(await readFile(calls, 'utf8'), 'setting\ndone setting\nsetting\ndone setting\n');
  assert.equal(await readFile(join(options.repoRoot, 'value'), 'utf8'), 'true');
});

test('a refused feature fails the report without preventing an authorized neighbor from running', async (t) => {
  const { options, calls } = await fixture(t);
  const report = await runFeatureDrivers({
    ...options, featureMap: [{ ...entry, id: 'unspecified', required: false }, entry],
  });
  assert.equal(report.status, 'fail');
  assert.deepEqual(report.features.map(({ featureId, status }) => [featureId, status]), [
    ['unspecified', 'blocked'], ['setting', 'pass'],
  ]);
  assert.deepEqual(report.features[0]?.reasons, ['No independent expected value is fixed in trusted policy.']);
  assert.equal(await readFile(calls, 'utf8'), 'setting\ndone setting\n');
});

test('an optional malformed observation fails the run and leaves its neighbor isolated in map order', async (t) => {
  const { options, summary, driver, calls } = await fixture(t);
  const malformed = {
    ...driver, id: 'broken', exercise: 'echo "$SVEGA_FEATURE_ID" >> "$CALLS"; echo "{" > "$SVEGA_OBSERVED_JSON"',
  };
  const { runDir, features, ...result } = await runFeatureDrivers({
    ...options, drivers: [driver, malformed], expected: { setting: 'true', wrong: 'true' },
    featureMap: [{ ...entry, id: 'wrong', driverId: 'broken', required: false }, entry],
    authorization: { trust: 'trusted', approvedDriverIds: ['reader', 'broken'] },
  });
  assert.deepEqual(result, { ...summary, status: 'fail' });
  assert.ok(runDir);
  assert.deepEqual(await readdir(options.cacheRoot), [basename(runDir)]);
  assert.deepEqual(features.map(({ featureId, status }) => [featureId, status]), [['wrong', 'fail'], ['setting', 'pass']]);
  const [bad, good] = features;
  assert.ok(bad?.workdir && good?.workdir);
  assert.deepEqual(bad.reasons, ['Observed JSON is malformed.']);
  assert.equal(good.observed, true);
  assert.equal(dirname(bad.workdir), runDir);
  assert.equal(dirname(good.workdir), runDir);
  assert.notEqual(bad.workdir, good.workdir);
  assert.equal(await readFile(calls, 'utf8'), 'wrong\ndone wrong\nsetting\ndone setting\n');
});

test('a failed startup retains the probe, teardown and service diagnostics', async (t) => {
  const { options, driver, calls } = await fixture(t);
  const failing = {
    ...driver, start: 'exit 4', diagnose: 'echo offline >&2; exit 2', teardown: 'echo busy >&2; exit 3',
  };
  const report = await runFeatureDrivers({ ...options, drivers: [failing] });
  assert.equal(report.status, 'fail');
  const [feature] = report.features;
  assert.ok(feature);
  assert.equal(feature.steps.start?.exitCode, 4);
  assert.equal(feature.steps.diagnose?.exitCode, 2);
  assert.equal(feature.steps.exercise, undefined);
  assert.equal(feature.steps.teardown?.exitCode, 3);
  assert.deepEqual(feature.reasons, ['Diagnose failed: offline', 'Teardown exited with 3: busy', 'Service exited with 4.']);
  await assert.rejects(readFile(calls), { code: 'ENOENT' });
});
