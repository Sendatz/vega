import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewedTask } from './cli-landing-explicit.test.fixture.js';

test('a carried verdict compares a moved review head against the explicit landing trunk', async (t) => {
  const task = await reviewedTask(t);
  const originalDefaultTrunk = task.repoGit('rev-parse', 'origin/main');
  const explicitTrunk = task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
  task.update();
  const head = task.git('rev-parse', 'HEAD');
  assert.notEqual(task.git('merge-base', head, 'origin/main'), head);
  assert.equal(task.repoGit('rev-parse', 'origin/release'), explicitTrunk);
  assert.equal(task.repoGit('rev-parse', 'origin/main'), originalDefaultTrunk);

  for (let index = 0; index < 2; index += 1) {
    const result = await task.checkMerge();
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /^Trunk impact: merge$/m);
    assert.match(result.stdout, /Verdict carried by stable patch ID/);
  }

  const [item] = await task.items();
  assert.equal(item?.stage, 'review-passed');
  assert.equal(item?.rebases, 1);
});
