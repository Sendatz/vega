import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import { identity, setupRepo } from './cli-economics-task-identity.test.fixture.js';
import { readModelRunSamples } from './core/economics-store.js';

test('task record-review records no identity for legacy task model labels and keeps the task', async (t) => {
  const { succeed, storePath, tasks, persisted, samplesPath, reviewable, review } = setupRepo(t);
  const labels = ['sonnet', 'codex'];
  for (const [index] of labels.entries()) {
    await succeed('task', 'add', `Update notes ${index}`, '--change', '--owner', 'cheap');
    await reviewable(`task-${index + 1}`);
  }
  const legacy = tasks();
  for (const [index, label] of labels.entries()) legacy.items[index].model = label;
  writeFileSync(storePath(), JSON.stringify(legacy));
  for (const [index] of labels.entries()) await review(`task-${index + 1}`, '--pass');

  const expected = { targetId: 'cheap', model: undefined, harness: undefined, passed: true };
  assert.deepEqual(persisted().map(identity), [expected, expected]);
  assert.deepEqual(persisted().map((sample) => Object.hasOwn(sample, 'model')), [false, false]);
  assert.deepEqual((await readModelRunSamples(samplesPath())).map(identity), [expected, expected]);
  assert.deepEqual(tasks().items.map((item: { model?: string }) => item.model), labels);
});
