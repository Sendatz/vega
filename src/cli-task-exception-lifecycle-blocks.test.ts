import assert from 'node:assert/strict';
import test from 'node:test';
import { scenario } from './cli-task-exception-lifecycle.test.fixture.js';

test('keeps blocking broken reproduction and never reuses an approval after a new commit', async (t) => {
  const s = await scenario(t);
  const worktree = await s.start('task-1');
  const first = await s.failCheck();
  assert.equal((await s.approve('task-1', first)).code, 0);

  const broken = await s.task(['run-checks', 'task-1'], { ...s.env, BREAK: '1' });
  assert.equal(broken.code, 1, broken.stdout);
  assert.match(broken.stdout, /repro: exited 1/u);
  assert.equal(broken.stdout.includes('Exception target'), false, broken.stdout);
  assert.equal(await s.failCheck(), first);

  assert.equal((await s.approve('task-1', first)).code, 0);
  s.commit(worktree, 'later.cjs', 'module.exports = 2;\n');
  const second = await s.failCheck();
  assert.notEqual(second, first);
  const reused = await s.approve('task-1', first);
  assert.equal(reused.code, 1, reused.stdout);
  assert.match(reused.stderr, /does not match/u);
});
