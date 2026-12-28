import test from 'node:test';
import { assertUnmerged, files, reviewed, task } from './cli-task-missing-trunk.test.fixture.js';
import { makeFixture } from './work-cli-git.test.fixture.js';

test('a task bound to base HEAD is not merged when no trunk resolves', async (t) => {
  const f = makeFixture(t, files);
  const { head } = await reviewed(f, ['--base', 'HEAD']);
  f.git(f.repo, 'branch', '-m', 'main', 'parked');
  f.git(f.repo, 'checkout', '--detach', head);

  assertUnmerged(f, await task(f, ['status']));
  assertUnmerged(f, await task(f, ['next']));
});
