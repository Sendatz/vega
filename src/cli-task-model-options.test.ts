import assert from 'node:assert/strict';
import test from 'node:test';
import { add } from './cli-task-model.test.fixture.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('identity options belong to task add only', async (t) => {
  const fx = makeFixture(t);
  await add(fx, 'task');

  for (const args of [['task'], ['task', 'status'], ['work', 'next'], ['task', 'reproduce', 'task-1']]) {
    for (const flag of ['--model', '--harness']) {
      const result = await fx.run([...args, flag, 'claude']);
      assert.equal(result.code, 1, `${args.join(' ')} ${flag}`);
      assert.match(result.stderr, new RegExp(`Unknown option '${flag}'`));
    }
  }

  const reproduced = await fx.run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--',
    process.execPath, '-e', 'process.exit(process.argv.filter((arg) => arg === "--model").length === 2 ? 0 : 1)',
    '--', '--model', '--model']);
  assert.equal(reproduced.code, 0, reproduced.stderr);

  const help = await fx.run(['work', '--help']);
  assert.match(help.stdout, /\[--harness <id>\] \[--model <full-id>\]/);
});
