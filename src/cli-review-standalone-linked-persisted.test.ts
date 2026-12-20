import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { standaloneFixture } from './cli-review-standalone.test.fixture.js';

test('late persisted task linking to a standalone-rejected PR demotes the task', async (t) => {
  const fx = await standaloneFixture(t);

  fx.commit('rejected-a');
  assert.equal((await fx.review('#42', 'fail')).code, 0);
  await fx.approveTask();
  const approved = readFileSync(fx.workPath);
  assert.deepEqual(fx.newGhCalls(), []);

  fx.link(42);
  const commands = [
    ['work', 'check-merge', 'task-1', '--trunk', 'main'],
    ['work', 'land', 'task-1', '--trunk', 'main'],
    ['task', 'status', '--json'],
    ['task', 'next', '--json'],
  ];
  for (const command of commands) {
    writeFileSync(fx.workPath, approved);
    fx.persistLink(42);
    const observed = await fx.run(...command);
    const output = `${observed.stdout}\n${observed.stderr}`;
    assert.doesNotMatch(output, /Trunk impact: merge|task merge task-1/, command.join(' '));
    if (command[0] === 'work') {
      assert.equal(observed.code, 1, output);
      assert.match(observed.stderr, /Cannot check merge for task-1 in stage in-progress/);
    } else assert.equal(observed.code, 0, output);
    assert.equal(fx.item().stage, 'in-progress', command.join(' '));
    assert.deepEqual(fx.newGhCalls(), [fx.branchRead], command.join(' '));
  }
});
