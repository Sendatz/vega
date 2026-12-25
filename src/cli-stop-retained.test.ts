import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { NOTE, project } from './cli-stop-active.test.fixture.js';

const SOURCE = 'export const empty = null;\n';
const PEER_HEAD = 'ref: refs/heads/local-peer\n';

async function switchedCheckout(t: test.TestContext) {
  const task = project(t);
  const { worktreeRoot, baseSha, branch } = (await task.add('task-1')).binding;
  const gitDir = readFileSync(join(worktreeRoot, '.git'), 'utf8').trim().replace(/^gitdir: /, '');
  const headPath = join(resolve(worktreeRoot, gitDir), 'HEAD');
  assert.equal(readFileSync(headPath, 'utf8').trim(), `ref: refs/heads/${branch}`);
  writeFileSync(join(task.fx.repo, '.git', 'refs', 'heads', 'local-peer'), `${baseSha}\n`);
  writeFileSync(headPath, PEER_HEAD);

  const assertRetained = async () => {
    assert.equal(readFileSync(join(worktreeRoot, 'search.js'), 'utf8'), SOURCE);
    assert.equal(readFileSync(headPath, 'utf8'), PEER_HEAD);
    const item = await task.stored();
    assert.ok(item.stage === 'stopped', item.stage);
    assert.deepEqual(item.stop, { reason: 'user-requested-stop', note: NOTE, at: item.updatedAt });
    return item;
  };
  return { task, worktreeRoot, assertRetained };
}

for (const group of ['task', 'work'] as const) {
  test(`${group} stop reports in JSON a clean checkout retained on another branch`, async (t) => {
    const { task, worktreeRoot, assertRetained } = await switchedCheckout(t);
    const reply = await task.stop(group, 'task-1');
    assert.deepEqual(reply.item, await assertRetained());
    assert.equal(reply.keptWorktree, worktreeRoot);
  });

  test(`${group} stop reports in text a clean checkout retained on another branch`, async (t) => {
    const { task, worktreeRoot, assertRetained } = await switchedCheckout(t);
    const stdout = await task.succeed(group, 'stop', 'task-1', '--reason', 'user-requested-stop', '--note', NOTE);
    await assertRetained();
    assert.ok(stdout.split('\n').includes(`Kept worktree: ${worktreeRoot}`), stdout);
  });
}

test('a text stop reports no checkout after removing it', async (t) => {
  const { add, succeed } = project(t);
  const { worktreeRoot } = (await add('task-1')).binding;
  const stdout = await succeed('task', 'stop', 'task-1', '--reason', 'user-requested-stop', '--note', NOTE);
  assert.equal(existsSync(worktreeRoot), false);
  assert.equal(stdout.includes(worktreeRoot), false, stdout);
});
