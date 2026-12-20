import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { assertUnmerged, files, reproduce, task } from './cli-task-missing-trunk.test.fixture.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('its own ref origin/task does not count as a trunk for the task branch', async (t) => {
  const f = makeFixture(t, files);
  f.git(f.repo, 'branch', '-m', 'main', 'parked');
  const root = join(f.root, 'task tree ü', 'repo');
  f.git(f.repo, 'worktree', 'add', '-b', 'task', root);
  f.git(root, 'update-ref', 'refs/remotes/origin/task', 'HEAD');
  await task(f, ['add', 'Own ref', '--bug', '--owner', 'worker', '--base', 'origin/task', '--worktree', root]);
  await reproduce(f, 'task-1');
  writeFileSync(join(root, 'calc.cjs'), 'module.exports=()=>1;\n');
  f.git(root, 'commit', '-am', 'Return one');
  f.git(root, 'update-ref', 'refs/remotes/origin/task', 'HEAD');
  await task(f, ['run-checks', 'task-1']);
  await task(f, ['record-review', 'task-1', '--by', 'other', '--pass', '--evidence', 'Read']);

  assertUnmerged(f, await task(f, ['status']));
  assertUnmerged(f, await task(f, ['next']));
});
