import assert from 'node:assert/strict';
import test from 'node:test';
import { assertUnmerged, files, item, reviewed, task } from './cli-task-missing-trunk.test.fixture.js';
import { makeFixture } from './work-cli-merge.test.fixture.js';

test('task status infers no local merge without a trunk, then observes a real fast-forward', async (t) => {
  const f = makeFixture(t, files);
  const { head } = await reviewed(f, ['--base', 'main']);
  f.git(f.repo, 'branch', '-m', 'main', 'parked');

  assertUnmerged(f, await task(f, ['status']));

  f.git(f.repo, 'branch', '-m', 'parked', 'main');
  f.git(f.repo, 'merge', '--ff-only', head);
  await task(f, ['status']);
  assert.equal(item(f).stage, 'merged');
  assert.equal('landing' in item(f), true);
});
