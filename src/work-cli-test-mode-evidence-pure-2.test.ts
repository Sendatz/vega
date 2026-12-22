import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { defaultWorkStorePath } from './core/work.js';
import { addPack, calc, files, modes, startTask, storedTask, succeed } from './work-cli-test-mode-evidence.test.fixture.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('an observed passing test advances the task and a v1 proof without testExecution stays readable', async (t) => {
  const fx = makeFixture(t, files);
  await addPack(fx, { tests: modes });
  await (await startTask(fx, 'task-1', { 'calc.js': `${calc}export const zero = 0;\n` }))();

  for (const mode of ['skipped', 'syntax']) await succeed(fx, 'test', '--mode', mode);

  await succeed(fx, 'task', 'run-checks', 'task-1', '--test-mode', 'behavior', '--json');
  const passed = storedTask(fx, 'task-1');
  assert.equal(passed.stage, 'checks-passed');
  assert.equal(passed.gate?.testMode, 'behavior');
  assert.equal(passed.gate?.testExecution?.status, 'success');

  const storePath = defaultWorkStorePath(fx.stateDir());
  const store = JSON.parse(readFileSync(storePath, 'utf8')) as { items: { gate?: { testExecution?: unknown } }[] };
  delete store.items[0]?.gate?.testExecution;
  writeFileSync(storePath, JSON.stringify(store));
  const status = await succeed(fx, 'task', 'status', '--json');
  assert.match(status.stdout, /"stage": ?"checks-passed"/);
  assert.doesNotMatch(status.stdout, /"testExecution"/);
});
