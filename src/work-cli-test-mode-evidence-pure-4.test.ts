import assert from 'node:assert/strict';
import test from 'node:test';
import { addPack, cli, files, startTask, storedTask } from './work-cli-test-mode-evidence.test.fixture.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('a failing unclassified pack check still runs and reports', async (t) => {
  const fx = makeFixture(t, files);
  await addPack(fx, { checks: [{ id: 'syntax', command: 'node --check calc.js', parser: 'exit-code' }] });
  await (await startTask(fx, 'task-1', { 'calc.js': 'export function add( {\n' }))();

  const checked = await cli(fx, 'task', 'run-checks', 'task-1', '--json');
  assert.equal(checked.code, 1, `${checked.stdout}\n${checked.stderr}`);
  const item = storedTask(fx, 'task-1');
  assert.equal(item.stage, 'in-progress');
  assert.match(item.lastGate?.failing.join('\n') ?? '', /custom: /);
});
