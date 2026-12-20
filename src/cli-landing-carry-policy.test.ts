import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewedTask } from './cli-landing-carry.test.fixture.js';

test('a carried verdict is withheld when trunk changes policy', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ '.svega.json': '{"policyPreset":"off"}\n' });
  task.update('merge');

  const observed = await task.checkMerge();
  assert.equal(observed.code, 1, `${observed.stdout}\n${observed.stderr}`);
  const status = await task.succeed('task', 'status', '--json');
  const items = JSON.parse(status.stdout) as { items: Array<{ stage: string; rebases: number }> };
  assert.equal(items.items[0]?.stage, 'in-progress');
  assert.equal(items.items[0]?.rebases, 0);
});
