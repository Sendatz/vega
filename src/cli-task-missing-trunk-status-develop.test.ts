import assert from 'node:assert/strict';
import test from 'node:test';
import { assertUnmerged, files, item, reviewed, task } from './cli-task-missing-trunk.test.fixture.js';
import { makeFixture } from './work-cli-merge.test.fixture.js';

test('task status observes a merge into a bound base branch with a non-default name', async (t) => {
  const f = makeFixture(t, files);
  f.git(f.repo, 'branch', '-m', 'main', 'develop');
  const { head } = await reviewed(f, ['--base', 'develop']);

  assertUnmerged(f, await task(f, ['status']));

  f.git(f.repo, 'merge', '--ff-only', head);
  await task(f, ['status']);
  assert.equal(item(f).stage, 'merged');
});
