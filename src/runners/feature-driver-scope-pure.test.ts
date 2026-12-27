import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { execFixtureGit } from '../core/git-setup.test.fixture.js';
import { changedPathsWithPreviousNames, runFeatureDrivers } from './feature-driver.js';
import {
  enterFeatureDriverGitEnv,
  leaveFeatureDriverGitEnv,
} from './feature-driver-authorization.test.fixture.js';
import { featureDriverFixture } from './feature-driver.test.fixture.js';

before(() => enterFeatureDriverGitEnv());
after(() => leaveFeatureDriverGitEnv());

const paths = ['README.md', 'src/new/pay.ts', 'src/old/pay.ts'];

test('changed paths include previous names of renamed files', async (t) => {
  const { repoRoot, baseSha, headSha } = await featureDriverFixture(t);
  assert.deepEqual(await changedPathsWithPreviousNames(repoRoot, baseSha, headSha), paths);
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

  execFixtureGit(options.repoRoot, ['checkout', '--detach', options.baseSha]);
  const stale = await runFeatureDrivers({
    ...options, featureMap: options.featureMap.filter((entry) => entry.id === 'pay-api'), drivers: [],
  });
  assert.equal(stale.status, 'fail');
  assert.deepEqual(stale.features.map(({ featureId, status }) => [featureId, status]), [['pay-api', 'blocked']]);
  assert.deepEqual(stale.features[0]?.reasons, ['Target worktree HEAD is not the evaluated head commit.']);
});
