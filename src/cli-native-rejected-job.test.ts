import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { job, posixOnly } from './cli-mission-schedule.test.fixture.js';
import { native } from './cli-native-job.test.fixture.js';
import { dependent } from './cli-native-order.test.fixture.js';

test('a native job stays blocked behind rejected work and can still be cleaned up', posixOnly, async (t) => {
  const { cacheRoot, plan, checked, gate, finish, assertBlocked } = await native(t, [job('a', 'a'), dependent('b', 'a')]);
  await finish('a', 'reject');
  await assertBlocked(gate('b'), 'b', 'a');
  await finish('b', 'escalate');
  assert.deepEqual(checked, []);
  assert.deepEqual(plan.jobs.map(({ worktreePath }) => existsSync(worktreePath)), [false, false]);
  writeFileSync(join(cacheRoot, 'runs', `${plan.runId}.json`), JSON.stringify({
    ...plan, jobs: plan.jobs.map((item) => ({ ...item, dependsOn: 'a' })),
  }));
  await assert.rejects(gate('b'), /Invalid mission manifest/);
});
