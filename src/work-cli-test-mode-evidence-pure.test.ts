import assert from 'node:assert/strict';
import test from 'node:test';
import { addPack, calc, cli, files, modes, startTask, storedTask } from './work-cli-test-mode-evidence.test.fixture.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('configured test modes without an observed passing test leave the task in progress', async (t) => {
  const fx = makeFixture(t, files);
  await addPack(fx, { tests: modes });
  await (await startTask(fx, 'task-1', { 'calc.js': `${calc}export const zero = 0;\n` }))();

  const rejected = {
    skipped: 'test:skipped (execution skipped)',
    syntax: 'test:syntax (execution unknown)',
    unrecognized: 'test:unrecognized (execution unknown)',
    failing: 'test:failing (exit 1)',
  };
  for (const [mode, reason] of Object.entries(rejected)) {
    const checked = await cli(fx, 'task', 'run-checks', 'task-1', '--test-mode', mode, '--json');
    assert.equal(checked.code, 1, `${mode}\n${checked.stdout}\n${checked.stderr}`);
    const item = storedTask(fx, 'task-1');
    assert.equal(item.stage, 'in-progress', mode);
    assert.equal(item.gate, undefined, mode);
    assert.deepEqual(item.lastGate?.failing, [reason]);
  }
});
