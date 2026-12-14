import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { execGit } from '../core/git.js';
import type { VerifyDriverSpec } from '../types.js';
import {
  runFeatureBaseline, runFeatureDrivers, type FeatureDriverEvidence, type FeatureDriverReport,
} from './feature-driver.js';
import { fixtureCommand } from './feature-driver.test.fixture.js';
import { baselineOf, failRetry, oracle, readRetry, retryOptions } from './feature-retry.test.fixture.js';

for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_ATTR_NOSYSTEM = '1';

function assertSingle(report: FeatureDriverReport) {
  const [feature] = report.features;
  assert.ok(feature);
  assert.equal(report.features.length, 1);
  assert.equal(report.status, feature.status);
}

test('the baseline runs the same selection on the base commit and the change runs on head', async (t) => {
  const run = await retryOptions(t, { envTemplate: { SVEGA_BEFORE_JSON: '{"retry":3}' } });
  const after = await runFeatureDrivers(run);
  const before = await runFeatureBaseline(run);
  assertSingle(after);
  assertSingle(before);
  assert.deepEqual(before.changedPaths, ['src/old/pay.ts']);
  assert.deepEqual(before.requiredFeatureIds, ['f']);
  assert.deepEqual([before.baseSha, before.headSha], [run.baseSha, run.headSha]);
  assert.deepEqual(after.features[0]?.observed, { retry: 5 });
  assert.deepEqual(before.features[0]?.observed, { retry: 3 });
  assert.equal(after.status, 'pass');
  assert.equal(before.status, 'fail');
  assert.deepEqual([before.baseSha, before.headSha, before.changedPaths, before.requiredFeatureIds],
    [after.baseSha, after.headSha, after.changedPaths, after.requiredFeatureIds]);
  assert.equal('reproduced' in (before.features[0] ?? {}), false);
  assert.equal((await execGit(run.repoRoot, ['rev-parse', 'HEAD'])).trim(), run.headSha);
  assert.equal((await execGit(run.repoRoot, ['worktree', 'list'])).trim().split('\n').length, 1);
});

test('the approved failure on base is a reproduction and the same scenario passes on head', async (t) => {
  const { run, report, evidence } = await baselineOf(t);
  assertSingle(report);
  assert.equal(evidence?.steps.exercise?.exitCode, 1);
  assert.deepEqual(evidence?.reasons, ['Exercise exited with 1: ']);
  assert.equal(report.status, 'fail');
  assert.equal(evidence?.status, 'fail');
  assert.equal(evidence?.reproduced, true, JSON.stringify(evidence?.reasons));
  assert.deepEqual(evidence?.observed, { retry: 3 });
  assert.deepEqual(evidence?.expected, { retry: 5 });
  assert.equal(evidence?.scenario, 'retries five times');
  const after = await runFeatureDrivers(run);
  assertSingle(after);
  assert.deepEqual(after.features[0]?.observed, { retry: 5 });
  assert.equal(after.features[0]?.steps.exercise?.exitCode, 0);
  assert.equal(after.status, 'pass', JSON.stringify(after.features[0]?.reasons));
  assert.equal('reproduced' in (after.features[0] ?? {}), false);
});

test('a healthy service with diagnostics, artifacts, and teardown still reproduces', async (t) => {
  const { report, evidence } = await baselineOf(t, {
    start: fixtureCommand('serve'), diagnose: fixtureCommand('probe'), teardown: fixtureCommand('teardown'), evidenceGlob: ['observed.json'],
  });
  assertSingle(report);
  assert.equal(evidence?.reproduced, true, JSON.stringify(evidence?.reasons));
  assert.ok(evidence.workdir && evidence.steps.start);
  assert.equal(evidence.steps.diagnose?.exitCode, 0);
  assert.equal(evidence.steps.exercise?.exitCode, 1);
  assert.equal(evidence.steps.teardown?.exitCode, 0);
  assert.deepEqual(evidence.observed, { retry: 3 });
  const sha256 = createHash('sha256').update('{"retry":3}').digest('hex');
  assert.deepEqual(evidence.artifacts, [{ path: 'observed.json', sha256 }]);
  const pid = Number(await readFile(join(evidence.workdir, 'tmp', 'service.pid'), 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('a passing, mismatched, or unobserved baseline is not a reproduction', async (t) => {
  const write = (body: string): string => `printf '%s' '${body}' > "$SVEGA_OBSERVED_JSON"; exit 1`;
  const cases = [
    ['read base', readRetry, 0, /does not match the expected value/],
    ['matching output', `printf '{"retry":3}' > "$SVEGA_OBSERVED_JSON"`, 0, /does not match the expected value/],
    ['exit 2', `${readRetry}; exit 2`, 2, /Exercise exited with 2/],
    ['different value', write('{"retry":4}'), 1, /does not match the approved before observation/],
    ['head value', write('{"retry":5}'), 1, /does not match the approved before observation/],
    ['malformed', write('{oops'), 1, /Observed JSON is malformed/],
    ['missing', 'exit 1', 1, /did not write observed JSON/],
  ] as const;
  for (const [label, exercise, exit, reason] of cases) {
    const { report, evidence } = await baselineOf(t, { exercise });
    assertSingle(report);
    assert.equal(evidence?.status, 'fail', label);
    assert.equal(evidence?.steps.exercise?.exitCode, exit);
    assert.match(evidence?.reasons.at(-1) ?? '', reason);
    assert.equal('reproduced' in (evidence ?? {}), false, exercise);
    assert.notEqual(evidence?.steps.exercise, undefined, exercise);
  }
});

function assertAuxiliaryFailure(evidence: FeatureDriverEvidence | undefined, driver: Partial<VerifyDriverSpec>) {
  assert.equal(evidence?.status, 'fail', JSON.stringify(driver));
  assert.ok(evidence?.reasons.some((reason) => !reason.startsWith('Exercise exited with 1')), JSON.stringify(evidence?.reasons));
  assert.equal('reproduced' in (evidence ?? {}), false, JSON.stringify(driver));
}

test('an auxiliary failure voids an otherwise matching reproduction', async (t) => {
  const cases: readonly [Partial<VerifyDriverSpec>, RegExp][] = [
    [{ exercise: `${readRetry}; sleep 5; exit 1`, timeoutMs: 500 }, /^Exercise exceeded 500ms/],
    [{ start: 'exit 23', teardown: 'true' }, /^Service exited with 23/],
    [{ diagnose: 'exit 1' }, /^Diagnose failed:/],
    [{ teardown: 'exit 7' }, /^Teardown exited with 7:/],
    [{ evidenceGlob: ['missing.png'] }, /^Required artifact is absent: missing\.png/],
    [{ exercise: `touch "$SVEGA_REPO_ROOT/stray.txt"; ${failRetry}` }, /^Driver modified the target worktree checkout under test/],
  ];
  for (const [driver, reason] of cases) {
    const { report, evidence } = await baselineOf(t, driver);
    assertSingle(report);
    assertAuxiliaryFailure(evidence, driver);
    assert.match(evidence?.reasons.at(-1) ?? '', reason);
    if (driver.timeoutMs !== undefined) assert.equal(evidence?.steps.exercise?.timedOut, true);
    if (driver.diagnose !== undefined) assert.equal(evidence?.steps.exercise, undefined);
  }

  const run = await retryOptions(t);
  const driver: VerifyDriverSpec = {
    id: 'd', kind: 'custom', timeoutMs: 10_000, envTemplate: { ...oracle, FIXTURE_CACHE: run.cacheRoot },
    exercise: [
      'parent=$(dirname "$SVEGA_REPO_ROOT")',
      'test "$(dirname "$parent")" = "$FIXTURE_CACHE" || exit 8',
      'test "$(pwd -P)" = "$SVEGA_REPO_ROOT" || exit 8',
      'printf %s "$SVEGA_REPO_ROOT" > "$FIXTURE_CACHE/candidate" || exit 8',
      'chmod 500 "$parent" || exit 8',
      failRetry,
    ].join('\n'),
  };
  try {
    const report = await runFeatureBaseline({ ...run, drivers: [driver] });
    assertSingle(report);
    const [evidence] = report.features;
    assertAuxiliaryFailure(evidence, driver);
    assert.deepEqual(evidence?.observed, { retry: 3 });
    assert.equal(evidence?.steps.exercise?.exitCode, 1);
    assert.equal(evidence?.reasons.length, 2);
    assert.equal(evidence?.reasons[0], 'Exercise exited with 1: ');
    assert.match(evidence?.reasons[1] ?? '', /^Could not remove the tested tree: EACCES/);
    const tree = await readFile(join(run.cacheRoot, 'candidate'), 'utf8');
    assert.match(basename(tree), /^candidate-/);
    assert.equal(dirname(tree), report.runDir);
    assert.equal(dirname(dirname(tree)), run.cacheRoot);
    assert.equal(await realpath(tree), tree);
    assert.equal((await stat(dirname(tree))).mode & 0o777, 0o500);
  } finally {
    for (const item of await readdir(run.cacheRoot, { withFileTypes: true })) {
      if (item.isDirectory() && item.name.startsWith('feature-driver-')) {
        const parent = join(run.cacheRoot, item.name);
        await chmod(parent, 0o700);
        assert.equal((await stat(parent)).mode & 0o777, 0o700);
      }
    }
  }
});
