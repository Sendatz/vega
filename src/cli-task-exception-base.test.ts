import assert from 'node:assert/strict';
import test from 'node:test';
import { approvedTask, assertNothingSaved, PASSED_WITH_EXCEPTION } from './cli-task-exception-base.test.fixture.js';

test('refuses an approved exception when the comparison branch is gone before the recheck', async (t) => {
  const s = await approvedTask(t);
  s.fx.git(s.fx.repo, 'branch', '-m', 'main', 'parked');

  await assertNothingSaved(s, await s.task(['run-checks', 'task-1']));

  s.fx.git(s.fx.repo, 'branch', '-m', 'parked', 'main');
  const checked = await s.task(['run-checks', 'task-1']);
  assert.equal(checked.code, 0, checked.stderr + checked.stdout);
  assert.match(checked.stdout, PASSED_WITH_EXCEPTION);
  assert.equal((await s.stored()).stage, 'checks-passed');
});
