import assert from 'node:assert/strict';
import test from 'node:test';
import { caller, commitPatchId, reviewedTask } from './cli-landing-carry.test.fixture.js';

test('a second review for the same PR on another head invalidates the pinned gate', async (t) => {
  const task = await reviewedTask(t);
  const original = await task.checkMerge();
  assert.equal(original.code, 0, `${original.stdout}\n${original.stderr}`);

  const originalHead = task.git('rev-parse', 'HEAD');
  task.repoGit('checkout', '-b', 'alternate', task.b0);
  task.repoWrite('caller.mjs', caller("export const tripled = () => value() * 3;\n"));
  task.repoGit('add', 'caller.mjs');
  task.repoGit('commit', '-m', 'change caller');
  const alternateBase = task.repoGit('rev-parse', 'HEAD');
  task.repoGit('cherry-pick', originalHead);
  const alternateHead = task.repoGit('rev-parse', 'HEAD');
  assert.equal(
    await commitPatchId(task.repoGit, task.repo, alternateHead),
    await commitPatchId(task.repoGit, task.repo, originalHead),
  );
  task.repoGit('checkout', '--detach', alternateHead);

  const recorded = await task.succeed(
    'pr', 'record-review', '--pr', 'work:task-1', '--owner', 'implementer', '--verifier', 'second-verifier',
    '--decision', 'pass', '--summary', 'reviewed a different head', '--evidence', 'reviewed alternate head',
    '--head', alternateHead, '--base', alternateBase,
  );
  assert.match(recorded.stdout, /Recorded pass verdict for work:task-1/);
  task.repoGit('checkout', 'main');

  for (let index = 0; index < 2; index += 1) {
    const observed = await task.checkMerge();
    assert.equal(observed.code, 1, `${observed.stdout}\n${observed.stderr}`);
    assert.doesNotMatch(observed.stdout, /^Trunk impact: merge$/m);
  }
  const after = await task.succeed('task', 'status', '--json');
  const items = JSON.parse(after.stdout) as { items: Array<{ stage: string; rebases: number }> };
  assert.equal(items.items[0]?.stage, 'in-progress');
  assert.equal(items.items[0]?.rebases, 0);
});
