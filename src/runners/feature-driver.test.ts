import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit } from '../core/git.js';
import type { VerifyDriverSpec } from '../types.js';
import {
  changedPathsWithPreviousNames, runFeatureBaseline, runFeatureDrivers,
  type FeatureDriverOptions, type FeatureDriverReport,
} from './feature-driver.js';

for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_ATTR_NOSYSTEM = '1';
process.env.PATH = [dirname(process.execPath), process.env.PATH].join(delimiter);

const entry = { id: 'setting', driverId: 'reader', required: true, scenario: 'read setting', coveredFiles: ['value'] };
const changedPaths = ['guide.md', 'value'];

async function fixture(t: TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(await realpath(cacheRoot), 'feature driver-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'caller');
  const calls = join(root, 'calls');
  await execGit(root, ['init', '--template=', '-b', 'main', repoRoot]);
  async function commit(value: string) {
    await writeFile(join(repoRoot, 'value'), value);
    await execGit(repoRoot, ['add', '--all']);
    await execGit(repoRoot, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', value]);
    return (await execGit(repoRoot, ['rev-parse', 'HEAD'])).trim();
  }
  const baseSha = await commit('false');
  await writeFile(join(repoRoot, 'guide.md'), 'unmapped');
  const headSha = await commit('true');
  const driver: VerifyDriverSpec = {
    id: 'reader', kind: 'cli', envTemplate: { CALLS: calls, SVEGA_BEFORE_JSON: 'false' },
    exercise: `
      echo "$SVEGA_FEATURE_ID" >> "$CALLS"
      cat value > "$SVEGA_OBSERVED_JSON"
      test "$(cat value)" = true || { echo disabled >&2; exit 1; }
    `,
    teardown: 'echo "done $SVEGA_FEATURE_ID" >> "$CALLS"',
  };
  const options: FeatureDriverOptions = {
    repoRoot, cacheRoot: join(root, 'run cache'), baseSha: 'main^', headSha: 'main',
    featureMap: [entry], drivers: [driver], expected: { setting: 'true' },
    authorization: { trust: 'trusted', approvedDriverIds: ['reader'] },
  };
  const summary = { baseSha, headSha, changedPaths, uncoveredPaths: ['guide.md'], requiredFeatureIds: ['setting'] };
  return { options, summary, driver, calls };
}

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

test('an unmapped change returns the pinned scope without creating a cache', async (t) => {
  const { options, summary } = await fixture(t);
  const input = { ...options, featureMap: [{ ...entry, coveredFiles: ['other'] }] };
  for (const run of [runFeatureDrivers, runFeatureBaseline]) {
    assert.deepEqual(await run(input), {
      ...summary, status: 'none', requiredFeatureIds: [], uncoveredPaths: changedPaths, features: [],
    });
  }
  await assert.rejects(readdir(options.cacheRoot), { code: 'ENOENT' });
});

async function assertBlocked(
  input: Awaited<ReturnType<typeof fixture>>, report: FeatureDriverReport, reason: string,
) {
  const { runDir, ...result } = report;
  assert.ok(runDir);
  assert.equal(dirname(runDir), input.options.cacheRoot);
  assert.deepEqual(result, {
    ...input.summary, status: 'fail', features: [{
      featureId: 'setting', driverId: 'reader', required: true, scenario: 'read setting',
      status: 'blocked', reasons: [reason], steps: {}, artifacts: [],
    }],
  });
  await assert.rejects(readFile(input.calls), { code: 'ENOENT' });
}

test('untrusted, missing policy and duplicate driver cases refuse execution', async (t) => {
  const input = await fixture(t);
  const { options, driver } = input;
  await assertBlocked(input, await runFeatureDrivers({
    ...options, authorization: { trust: 'untrusted', approvedDriverIds: ['reader'] },
  }), 'Driver reader is not authorized by trust policy.');
  await assertBlocked(input, await runFeatureDrivers({ ...options, expected: {} }),
    'No independent expected value is fixed in trusted policy.');
  await assertBlocked(input, await runFeatureDrivers({ ...options, drivers: [driver, driver] }),
    'Driver reader is defined more than once.');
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

test('a stale checkout blocks both operations before launch', async (t) => {
  const input = await fixture(t);
  await execGit(input.options.repoRoot, ['checkout', '--detach', input.summary.baseSha]);
  for (const run of [runFeatureDrivers, runFeatureBaseline]) {
    await assertBlocked(input, await run(input.options), 'Target worktree HEAD is not the evaluated head commit.');
  }
});

test('a dirty baseline launches no driver step and preserves the caller edit', async (t) => {
  const input = await fixture(t);
  const value = join(input.options.repoRoot, 'value');
  await writeFile(value, 'draft');
  const driver = { ...input.driver, start: 'echo start >> "$CALLS"', diagnose: 'echo probe >> "$CALLS"' };
  await assertBlocked(input, await runFeatureBaseline({ ...input.options, drivers: [driver] }),
    'A baseline run needs a clean target worktree; commit or move uncommitted changes first.');
  assert.equal(await readFile(value, 'utf8'), 'draft');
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
