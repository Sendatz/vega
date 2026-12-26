import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { job, posixOnly } from './cli-mission-schedule.test.fixture.js';
import { native } from './cli-native-job.test.fixture.js';
import { dependent } from './cli-native-order.test.fixture.js';

test('a native job needs usable approval evidence from every direct predecessor', posixOnly, async (t) => {
  const { plan, evidence, head, checked, gate, finish, assertBlocked } = await native(t,
    [dependent('c', 'a', 'b'), job('a', 'a'), dependent('b', 'a')]);
  assert.deepEqual(plan.jobs.map(({ dependsOn }) => dependsOn), [['a', 'b'], undefined, ['a']]);
  await assertBlocked(gate('b'), 'b', 'a');
  assert.deepEqual(checked, []);
  await gate('a');
  await finish('a');
  await assertBlocked(gate('c'), 'c', 'b');
  assert.equal((await gate('b')).status, 'pass');
  const path = evidence('a');
  const healthy = readFileSync(path, 'utf8');
  const state = JSON.parse(healthy);
  const outcome = (change: object) => JSON.stringify({ ...state, outcome: { ...state.outcome, ...change } });
  for (const content of [
    '{', JSON.stringify({ ...state, phase: 'pr-handled' }),
    outcome({ runId: 'other-run' }), outcome({ jobId: 'b' }), outcome({ branchName: 'other' }), outcome({ baseSha: '0'.repeat(40) }),
    outcome({ commitSha: undefined, headSha: undefined }), outcome({ headSha: '0'.repeat(40) }), outcome({ verdict: 'escalate' }),
  ]) {
    writeFileSync(path, content);
    await assertBlocked(finish('b'), 'b', 'a');
  }
  rmSync(path);
  await assertBlocked(finish('b'), 'b', 'a');
  assert.equal(head('b'), plan.jobs[2]?.baseSha);
  writeFileSync(path, healthy);
  const approved = await finish('b');
  assert.equal(approved.verdict, 'approve');
  rmSync(path);
  assert.deepEqual(await finish('b'), approved);
});
