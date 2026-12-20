import assert from 'node:assert/strict';
import test from 'node:test';
import { caller, reviewedTask } from './cli-landing-carry.test.fixture.js';

test('a reviewed verdict is withheld when the bound worktree checks out a different HEAD (without-carry)', async (t) => {
  const scenario: string = 'without-carry';
  const task = await reviewedTask(t);
  if (scenario !== 'without-carry') {
    task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
    task.update('rebase');
    const carried = await task.checkMerge();
    assert.equal(carried.code, 0, `${carried.stdout}\n${carried.stderr}`);
    assert.match(carried.stdout, /^Trunk impact: merge$/m);
  }

  task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  task.git('checkout', '--detach', 'HEAD');
  task.git('merge', '--no-edit', 'origin/main');
  if (scenario !== 'carry-without-remote-update') {
    task.git('push', 'origin', 'HEAD:refs/heads/svega/task-1');
  }

  for (let index = 0; index < 2; index += 1) {
    const observed = await task.checkMerge();
    assert.equal(observed.code, 1, `${observed.stdout}\n${observed.stderr}`);
    assert.match(`${observed.stdout}\n${observed.stderr}`, /Fresh independent verification is required|in stage in-progress/);
    assert.doesNotMatch(observed.stdout, /^Trunk impact: merge$/m);
    const next = await task.run('task', 'next', 'task-1', '--trunk', 'origin/main');
    assert.doesNotMatch(next.stdout, /svega task merge task-1/);
  }

  const status = await task.succeed('task', 'status', '--json');
  const items = JSON.parse(status.stdout) as { items: Array<{ stage: string }> };
  assert.equal(items.items[0]?.stage, 'in-progress');
});
