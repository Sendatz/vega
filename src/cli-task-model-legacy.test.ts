import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import { add, readStore } from './cli-task-model.test.fixture.js';
import { defaultWorkStorePath } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('next add leaves a legacy model row unchanged', async (t) => {
  const fx = makeFixture(t);
  await add(fx, 'task');
  const store = readStore(fx);
  const legacy = { ...store.items[0], model: 'sonnet' };
  writeFileSync(defaultWorkStorePath(fx.stateDir()), JSON.stringify({ ...store, items: [legacy] }));

  await add(fx, 'task', '--model', 'vendor-large', '--harness', 'claude');

  assert.deepEqual(readStore(fx).items[0], legacy);
});
