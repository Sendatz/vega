import assert from 'node:assert/strict';
import test from 'node:test';
import { lib, reviewedTask } from './cli-landing-carry.test.fixture.js';

test('a carried verdict is withheld after the branch content changes', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
  task.update('merge');
  task.commit({ 'lib.mjs': lib(3) }, 'change after carry');

  for (let index = 0; index < 2; index += 1) {
    const observed = await task.checkMerge();
    assert.equal(observed.code, 1, `${observed.stdout}\n${observed.stderr}`);
  }
  const status = await task.succeed('task', 'status', '--json');
  const items = JSON.parse(status.stdout) as { items: Array<{ stage: string; rebases: number }> };
  assert.equal(items.items[0]?.stage, 'in-progress');
  assert.equal(items.items[0]?.rebases, 0);
});
