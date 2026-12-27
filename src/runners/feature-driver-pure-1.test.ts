import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { execFixtureGit } from '../core/git-setup.test.fixture.js';
import { runFeatureBaseline, runFeatureDrivers } from './feature-driver.js';
import { assertBlocked, changedPaths, entry, fixture, setupFeatureDriverCoreEnv } from './feature-driver-core.test.fixture.js';

setupFeatureDriverCoreEnv();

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

test('a stale checkout blocks both operations before launch', async (t) => {
  const input = await fixture(t);
  execFixtureGit(input.options.repoRoot, ['checkout', '--detach', input.summary.baseSha]);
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
