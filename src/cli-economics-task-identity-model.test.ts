import assert from 'node:assert/strict';
import test from 'node:test';
import { identity, setupRepo } from './cli-economics-task-identity.test.fixture.js';
import { readModelRunSamples } from './core/economics-store.js';

test('task record-review keeps a model-only identity and invents none', async (t) => {
  const { succeed, persisted, samplesPath, reviewable, review } = setupRepo(t);
  await succeed('task', 'add', 'Update notes', '--change', '--owner', 'cheap', '--model', 'vendor-exact');
  await succeed('task', 'add', 'Update docs', '--change', '--owner', 'cheap');
  for (const id of ['task-1', 'task-2']) {
    await reviewable(id);
    await review(id, '--pass');
  }

  const expected = [
    { targetId: 'cheap', model: 'vendor-exact', harness: undefined, passed: true },
    { targetId: 'cheap', model: undefined, harness: undefined, passed: true },
  ];
  assert.deepEqual(persisted().map(identity), expected);
  assert.deepEqual((await readModelRunSamples(samplesPath())).map(identity), expected);
  assert.deepEqual(persisted().map((sample) => [Object.hasOwn(sample, 'model'), Object.hasOwn(sample, 'harness')]),
    [[true, false], [false, false]]);
});
