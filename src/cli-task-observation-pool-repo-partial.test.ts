import test from 'node:test';
import { assertLocalMergeBehavior } from './cli-task-observation-pool.test.fixture.js';

test('task status and next do not record a local merge with multiple open tasks and repo-partial gh', async (t) => {
  await assertLocalMergeBehavior(t, 'repo-partial');
});
