import test from 'node:test';
import { assertLocalMergeBehavior } from './cli-task-observation-pool.test.fixture.js';

test('task status and next record a local merge with multiple open tasks and unreachable gh', async (t) => {
  await assertLocalMergeBehavior(t, 'unreachable');
});
