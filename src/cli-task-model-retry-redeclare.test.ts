import assert from 'node:assert/strict';
import test from 'node:test';
import { A, B, candidate, commit, declared, flags, gateEvents, identity, storeText, task } from './cli-task-model-retry.test.fixture.js';

test('a changed retry records the new pair and a passed candidate cannot be redeclared', async (t) => {
  const fx = await candidate(t);

  const failed = await fx.run(['task', 'run-checks', 'task-1', ...flags(A)]);
  assert.equal(failed.code, 1, failed.stderr);
  assert.match(failed.stdout, /Checks failed/);
  const [first] = gateEvents(task(fx));
  assert.equal(task(fx).stage, 'in-progress');

  commit(fx, 'good\n');
  const passed = await fx.run(['work', 'run-checks', 'task-1', `--harness=${B.harness}`, `--model=${B.model}`]);
  assert.equal(passed.code, 0, passed.stderr);
  assert.match(passed.stdout, /Independent reviewer instructions/);
  assert.match(passed.stdout, /task record-review task-1 --pass/);

  const item = task(fx);
  assert.equal(item.stage, 'checks-passed');
  assert.equal(item.ownerId, 'ana');
  assert.deepEqual(identity(item), B);
  assert.deepEqual(gateEvents(item)[0], first);
  assert.deepEqual(gateEvents(item).map((event) => event.implementation), [declared(A), declared(B)]);

  const before = storeText(fx);
  for (const pair of [A, B]) {
    const again = await fx.run(['task', 'run-checks', 'task-1', ...flags(pair)]);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /only while task-1 is in progress/i);
    assert.equal(storeText(fx), before);
  }

  const reviewed = await fx.run(['task', 'record-review', 'task-1', '--pass', '--by', 'ben', '--evidence', 'read app.txt']);
  assert.equal(reviewed.code, 0, reviewed.stderr);
  const verdict = task(fx).history.findLast((event) => event.cause === 'verdict');
  assert.deepEqual(verdict?.implementation, declared(B));
});
