import assert from 'node:assert/strict';
import test from 'node:test';
import { caller, reviewedTask } from './cli-landing-carry.test.fixture.js';

test('a carried verdict is withheld when incorporated trunk changed a tested caller', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  task.update('merge');

  for (let index = 0; index < 2; index += 1) {
    const observed = await task.checkMerge();
    assert.equal(observed.code, 1, `${observed.stdout}\n${observed.stderr}`);
    assert.match(`${observed.stdout}\n${observed.stderr}`, /Fresh independent verification is required|in stage in-progress/);
  }
  const status = await task.succeed('task', 'status', '--json');
  const items = JSON.parse(status.stdout) as { items: Array<{ stage: string; rebases: number }> };
  assert.equal(items.items[0]?.stage, 'in-progress');
  assert.equal(items.items[0]?.rebases, 0);
});
