import assert from 'node:assert/strict';
import test from 'node:test';
import { B, candidate, rejected, storeText } from './cli-task-model-retry.test.fixture.js';

test('run-checks refuses a bad declaration without mutation', async (t) => {
  const fx = await candidate(t);
  const before = storeText(fx);

  for (const command of [['task', 'run-checks'], ['work', 'run-checks'], ['work', 'gate']]) {
    for (const [extra, message] of rejected) {
      const result = await fx.run([...command, 'task-1', ...extra]);
      const label = [...command, ...extra].join(' ');
      assert.equal(result.code, 1, label);
      assert.match(result.stderr, message, label);
      assert.equal(storeText(fx), before, label);
    }
  }

  for (const action of [['status'], ['next'], ['record-review', 'task-1'], ['stop', 'task-1']]) {
    for (const flag of ['--model', '--harness']) {
      const result = await fx.run(['task', ...action, flag, B.model]);
      assert.match(result.stderr, new RegExp(`Unknown option '${flag}'`), `${action.join(' ')} ${flag}`);
    }
  }
  assert.equal(storeText(fx), before);
});
