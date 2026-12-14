import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { execGit } from '../core/git.js';
import { changedPathsWithPreviousNames, runFeatureDrivers } from './feature-driver.js';
import { featureDriverFixture, fixtureCommand } from './feature-driver.test.fixture.js';

for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_ATTR_NOSYSTEM = '1';

const paths = ['README.md', 'src/new/pay.ts', 'src/old/pay.ts'];
const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

test('changed paths include previous names of renamed files', async (t) => {
  const { repoRoot, baseSha, headSha } = await featureDriverFixture(t);
  assert.deepEqual(await changedPathsWithPreviousNames(repoRoot, baseSha, headSha), paths);
});

test('runs real CLI, API, and web-style drivers and records digests, artifacts, and uncovered paths', async (t) => {
  const options = await featureDriverFixture(t);
  const report = await runFeatureDrivers(options);
  assert.equal(report.status, 'pass', JSON.stringify(report.features.map((feature) => feature.reasons)));
  assert.deepEqual(report.changedPaths, paths);
  assert.deepEqual(report.uncoveredPaths, ['README.md']);
  assert.deepEqual(report.requiredFeatureIds, ['pay-web']);
  assert.deepEqual(report.features.map((feature) => feature.featureId), ['pay-web', 'pay-api', 'pay-cli']);

  const [web, api, cli] = report.features;
  assert.ok(web?.workdir && api?.workdir && cli?.workdir);
  assert.equal(web.scenario, 'checkout page shows paid');
  assert.equal(web.driverId, 'web');
  assert.deepEqual(web.expected, web.observed);
  assert.deepEqual(web.observed, { status: 'paid', title: 'Fixture Checkout' });
  assert.equal(web.steps.exercise?.command, fixtureCommand('web'));
  assert.equal(web.steps.exercise?.exitCode, 0);
  assert.equal(web.steps.exercise.stdoutSha256, digest(''));
  assert.deepEqual(web.artifacts, [{
    path: 'page.html', sha256: digest('<!doctype html><title>Fixture Checkout</title><h1 id="status">paid</h1>'),
  }]);
  assert.deepEqual(api.observed, { currency: 'USD', total: 42 });
  assert.deepEqual(api.artifacts, [{ path: 'api.json', sha256: digest('{"total":42,"currency":"USD"}') }]);
  assert.deepEqual(cli.observed, { answer: '42' });
  assert.notEqual(web.port, api.port);
  for (const service of [web, api]) {
    assert.ok(service.workdir && service.port);
    assert.equal(service.steps.diagnose?.exitCode, 0);
    assert.equal(service.steps.teardown?.exitCode, 0);
    const pid = Number(await readFile(join(service.workdir, 'tmp', 'service.pid'), 'utf8'));
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }

  const env = await readFile(join(cli.workdir, 'evidence', 'env.json'), 'utf8');
  const db = join(cli.workdir, 'tmp', 'state.db');
  assert.deepEqual(JSON.parse(env), { db, port: String(cli.port) });
  assert.equal(await readFile(db, 'utf8'), '42\n');
  assert.deepEqual(cli.artifacts, [{ path: 'env.json', sha256: digest(env) }]);

  assert.ok(report.runDir);
  assert.equal(dirname(report.runDir), options.cacheRoot);
  const dirs = [web.workdir, api.workdir, cli.workdir];
  for (const dir of dirs) assert.equal(dirname(dir), report.runDir);
  assert.deepEqual((await readdir(report.runDir)).sort(), dirs.map((dir) => basename(dir)).sort());
  assert.equal(await execGit(options.repoRoot, ['status', '--porcelain']), '');
  assert.equal((await execGit(options.repoRoot, ['rev-parse', 'HEAD'])).trim(), options.headSha);
});

test('a web mismatch fails the report while the other mapped features still run', async (t) => {
  const options = await featureDriverFixture(t);
  const report = await runFeatureDrivers({
    ...options, expected: { ...options.expected, 'pay-web': '{"status":"refunded","title":"Fixture Checkout"}' },
  });
  assert.equal(report.status, 'fail');
  assert.deepEqual(report.features.map(({ featureId, status }) => [featureId, status]), [
    ['pay-web', 'fail'], ['pay-api', 'pass'], ['pay-cli', 'pass'],
  ]);
  const [web, api, cli] = report.features;
  assert.deepEqual(web?.expected, { status: 'refunded', title: 'Fixture Checkout' });
  assert.deepEqual(web.observed, { status: 'paid', title: 'Fixture Checkout' });
  assert.deepEqual(api?.observed, { currency: 'USD', total: 42 });
  assert.deepEqual(cli?.observed, { answer: '42' });
  assert.deepEqual(web.reasons, ['Observed JSON does not match the expected value.']);
  assert.equal(web.steps.teardown?.exitCode, 0);
});

test('a README-only change remains uncovered and creates no run directory', async (t) => {
  const options = await featureDriverFixture(t);
  const { repoRoot, baseSha } = options;
  await execGit(repoRoot, ['checkout', '--detach', baseSha]);
  await execGit(repoRoot, ['checkout', options.headSha, '--', 'README.md']);
  await execGit(repoRoot, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'README only']);
  const headSha = (await execGit(repoRoot, ['rev-parse', 'HEAD'])).trim();
  assert.deepEqual(await runFeatureDrivers({ ...options, headSha }), {
    baseSha, headSha, changedPaths: ['README.md'], uncoveredPaths: ['README.md'],
    status: 'none', requiredFeatureIds: [], features: [],
  });
  await assert.rejects(readdir(options.cacheRoot), { code: 'ENOENT' });
});

test('the driver rejects an internal cache and checks stale HEAD only for selected features', async (t) => {
  const options = await featureDriverFixture(t);
  const cacheRoot = join(options.repoRoot, '.cache');
  await assert.rejects(runFeatureDrivers({ ...options, cacheRoot }), /outside the target worktree/);
  await assert.rejects(readdir(cacheRoot), { code: 'ENOENT' });

  const empty = await runFeatureDrivers({ ...options, headSha: options.baseSha });
  assert.equal(empty.status, 'none');
  assert.deepEqual(empty.features, []);
  assert.equal(empty.runDir, undefined);
  await assert.rejects(readdir(options.cacheRoot), { code: 'ENOENT' });

  await execGit(options.repoRoot, ['checkout', '--detach', options.baseSha]);
  const stale = await runFeatureDrivers({
    ...options, featureMap: options.featureMap.filter((entry) => entry.id === 'pay-api'), drivers: [],
  });
  assert.equal(stale.status, 'fail');
  assert.deepEqual(stale.features.map(({ featureId, status }) => [featureId, status]), [['pay-api', 'blocked']]);
  assert.deepEqual(stale.features[0]?.reasons, ['Target worktree HEAD is not the evaluated head commit.']);
});
