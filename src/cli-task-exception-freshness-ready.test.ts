import test from 'node:test';
import { assertStillReady, checkedTask } from './cli-task-exception-freshness.test.fixture.js';

test('keeps inviting a reviewer while a signed exception remains valid', async (t) => {
  const s = await checkedTask(t, true);
  await assertStillReady(s);
});
