import assert from 'node:assert/strict';
import test from 'node:test';
import { add, addExternalWorktree, rejected, snapshot } from './cli-task-model.test.fixture.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('task add and work add reject bad identity before any reservation or worktree', async (t) => {
  const fx = makeFixture(t);
  await add(fx, 'task');
  const external = addExternalWorktree(fx);
  const before = snapshot(fx);

  for (const command of ['task', 'work']) {
    for (const [flags, message] of rejected) {
      for (const binding of [[], external]) {
        const result = await fx.run([command, 'add', 'Update notes', ...binding, ...flags]);
        const label = [command, ...binding, ...flags].join(' ');
        assert.equal(result.code, 1, label);
        assert.match(result.stderr, message, label);
        assert.deepEqual(snapshot(fx), before, label);
      }
    }
  }

  const early = await fx.run(['task', 'add', 'Update notes', '--model', 'vendor-large', '--model=vendor-large', '--base', 'missing']);
  assert.match(early.stderr, /--model may be given only once/);
});
