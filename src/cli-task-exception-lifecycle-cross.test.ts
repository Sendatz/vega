import assert from 'node:assert/strict';
import test from 'node:test';
import { scenario } from './cli-task-exception-lifecycle.test.fixture.js';

test('refuses cross-task approval reuse and multi-finding exception targets', async (t) => {
  const s = await scenario(t);
  const worktree = await s.start('task-1');
  const first = await s.failCheck();
  assert.equal((await s.approve('task-1', first)).code, 0);

  await s.start('task-2');
  const other = await s.failCheck('task-2');
  assert.notEqual(other, first);
  const crossed = await s.approve('task-2', first);
  assert.equal(crossed.code, 1, crossed.stdout);
  assert.match(crossed.stderr, /does not match/u);

  s.commit(worktree, 'more.ts', 'export const again = (y?: number): number => y!;\n');
  const two = await s.task(['run-checks', 'task-1', '--json']);
  assert.equal(two.code, 1, two.stdout);
  assert.equal(Object.hasOwn(JSON.parse(two.stdout) as object, 'exceptionTargetId'), false, two.stdout);
});
