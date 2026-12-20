import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewedTask } from './cli-landing-carry.test.fixture.js';

test('a carried verdict stays pinned and valid on two observations after unrelated trunk movement', async (t) => {
  const task = await reviewedTask(t);
  const before = await task.succeed('task', 'status', '--json');
  const beforeItems = JSON.parse(before.stdout) as { items: Array<{ gate?: { headSha: string } }> };
  const originalGateHead = beforeItems.items[0]?.gate?.headSha;
  assert.ok(originalGateHead);
  task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
  task.update('merge');

  for (let index = 0; index < 2; index += 1) {
    const observed = await task.checkMerge();
    assert.equal(observed.code, 0, `${observed.stdout}\n${observed.stderr}`);
    assert.match(observed.stdout, /^Trunk impact: merge$/m);
    assert.match(observed.stdout, /Verdict carried by stable patch ID/);
  }
  const after = await task.succeed('task', 'status', '--json');
  const afterItems = JSON.parse(after.stdout) as { items: Array<{ stage: string; rebases: number; gate?: { headSha: string } }> };
  assert.equal(afterItems.items[0]?.stage, 'review-passed');
  assert.equal(afterItems.items[0]?.rebases, 1);
  assert.equal(afterItems.items[0]?.gate?.headSha, originalGateHead);
});
