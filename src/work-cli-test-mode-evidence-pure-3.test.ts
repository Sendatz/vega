import assert from 'node:assert/strict';
import test from 'node:test';
import { addPack, calc, cli, files, startTask, storedTask, succeed } from './work-cli-test-mode-evidence.test.fixture.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('a passing pack syntax check alone does not exercise a change, but a behavioral repro does', async (t) => {
  const fx = makeFixture(t, files);
  await addPack(fx, { checks: [{ id: 'syntax', command: 'node --check calc.js', parser: 'exit-code' }] });
  await (await startTask(fx, 'task-1', { 'calc.js': `${calc}export const zero = 0;\n` }))();

  const staticOnly = await cli(fx, 'task', 'run-checks', 'task-1', '--json');
  assert.equal(staticOnly.code, 1, `${staticOnly.stdout}\n${staticOnly.stderr}`);
  const rejected = storedTask(fx, 'task-1');
  assert.equal(rejected.stage, 'in-progress');
  assert.deepEqual(rejected.lastGate?.failing, ['Nothing exercised this change. Run svega pack generate.']);

  const commit = await startTask(fx, 'task-2', { 'calc.js': `${calc}export const one = 1;\n` });
  await succeed(fx, 'task', 'reproduce', 'task-2', '--accept-passing-base', '--', process.execPath, '-e',
    "require('node:test')('adds', async () => require('node:assert/strict').equal((await import('./calc.js')).add(2, 3), 5));");
  await commit();
  await succeed(fx, 'task', 'run-checks', 'task-2', '--json');
  assert.equal(storedTask(fx, 'task-2').stage, 'checks-passed');
});
