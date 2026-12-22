import assert from 'node:assert/strict';
import test from 'node:test';
import { addPack, cli, files, modes, startTask, storedTask } from './work-cli-test-mode-evidence.test.fixture.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('a policy finding offers an exception only when a test exercised the change', async (t) => {
  const fx = makeFixture(t, { ...files, 'package.json': '{"type":"module","dependencies":{"@nestjs/core":"1.0.0"}}\n' });
  await addPack(fx, { tests: modes });
  const unsafe = 'export const first = (values: string[]): string => values[0]!;\n';
  await (await startTask(fx, 'task-1', { 'unsafe.ts': unsafe }))();

  for (const mode of ['syntax', 'skipped', 'behavior']) {
    const checked = await cli(fx, 'task', 'run-checks', 'task-1', '--test-mode', mode, '--json');
    assert.equal(checked.code, 1, `${mode}\n${checked.stdout}\n${checked.stderr}`);
    const item = storedTask(fx, 'task-1');
    assert.equal(item.stage, 'in-progress', mode);
    assert.equal(item.lastGate?.exceptionTarget !== undefined, mode === 'behavior', mode);
  }
});
