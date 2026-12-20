import assert from 'node:assert/strict';
import test from 'node:test';
import { identity, setupRepo } from './cli-economics-task-identity.test.fixture.js';
import { readModelRunSamples } from './core/economics-store.js';

test('task record-review --fail keeps the declared harness and model', async (t) => {
  const { succeed, persisted, samplesPath, reviewable, review } = setupRepo(t);
  await succeed('task', 'add', 'Update notes', '--change', '--owner', 'cheap', '--harness', 'devin', '--model', 'Vendor/Exact-Model-4.1');
  await reviewable('task-1');
  await review('task-1', '--fail');

  const expected = { targetId: 'cheap', model: 'Vendor/Exact-Model-4.1', harness: 'devin', passed: false };
  assert.deepEqual(persisted().map(identity), [expected]);
  assert.deepEqual((await readModelRunSamples(samplesPath())).map(identity), [expected]);
});
