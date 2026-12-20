import assert from 'node:assert/strict';
import test from 'node:test';
import { approvedTask, assertNothingSaved } from './cli-task-exception-base.test.fixture.js';

test('refuses an approved exception when the comparison branch disappears during the recheck', async (t) => {
  const s = await approvedTask(t);

  await assertNothingSaved(s, await s.task(['run-checks', 'task-1'], { ...s.env, PARK_MAIN: '1' }));
  assert.equal(s.fx.git(s.fx.repo, 'branch', '--list', 'main'), '');
});
