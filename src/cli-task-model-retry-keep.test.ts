import assert from 'node:assert/strict';
import test from 'node:test';
import { A, candidate, commit, declared, gateEvents, identity, task } from './cli-task-model-retry.test.fixture.js';

test('run-checks without a declaration keeps the stored identity', async (t) => {
  const fx = await candidate(t);
  commit(fx, 'good\n');

  const result = await fx.run(['task', 'run-checks', 'task-1']);

  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(identity(task(fx)), A);
  assert.deepEqual(gateEvents(task(fx)).map((event) => event.implementation), [declared(A)]);
});
