import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { project } from './cli-stop-active.test.fixture.js';
import { claimActiveRun, pidIsAlive } from './core/work.js';

test('an idle stop releases a clean checkout and retains changed or user-owned ones', async (t) => {
  const { fx, stored, add, stop, save } = project(t);
  const registered = () => new Set(fx.git(fx.repo, 'worktree', 'list', '--porcelain').split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length)));

  const clean = (await add('task-1')).binding.worktreeRoot;
  assert.equal(existsSync(clean), true);
  assert.deepEqual(registered(), new Set([fx.repo, clean]));
  assert.equal((await stop('task', 'task-1')).keptWorktree, undefined);
  assert.equal(existsSync(clean), false);
  assert.deepEqual(registered(), new Set([fx.repo]));

  const changed = (await add('task-2')).binding.worktreeRoot;
  writeFileSync(join(changed, 'search.js'), 'export const empty = [];\n');
  assert.equal((await stop('work', 'task-2')).keptWorktree, changed);
  assert.equal(existsSync(join(changed, 'search.js')), true);
  assert.deepEqual(registered(), new Set([fx.repo, changed]));

  const owned = join(fx.root, 'owned');
  fx.git(fx.repo, 'worktree', 'add', '-b', 'feat/owned', owned, 'main');
  assert.equal((await add('task-3', '--worktree', owned)).binding.ownership, 'external');
  assert.equal((await stop('task', 'task-3')).keptWorktree, undefined);
  assert.equal(existsSync(join(owned, 'search.js')), true);
  assert.deepEqual(registered(), new Set([fx.repo, changed, owned]));

  const deadPid = 2_147_483_647;
  const abandoned = await add('task-4');
  assert.equal(pidIsAlive(deadPid), false);
  await save(claimActiveRun(abandoned, 'repro', deadPid, 'dead-run', abandoned.updatedAt));
  assert.equal((await stored('task-4')).activeRun?.pid, deadPid);
  assert.equal(existsSync(abandoned.binding.worktreeRoot), true);
  assert.deepEqual(registered(), new Set([fx.repo, changed, owned, abandoned.binding.worktreeRoot]));
  const released = await stop('task', 'task-4');
  assert.equal(released.keptWorktree, undefined);
  assert.equal(released.item.stage, 'stopped');
  assert.equal('activeRun' in released.item, false);
  assert.deepEqual(await stored('task-4'), released.item);
  assert.equal(existsSync(abandoned.binding.worktreeRoot), false);

  assert.deepEqual(registered(), new Set([fx.repo, changed, owned]));
  assert.equal(readFileSync(join(changed, 'search.js'), 'utf8'), 'export const empty = [];\n');
  assert.equal(readFileSync(join(owned, 'search.js'), 'utf8'), 'export const empty = null;\n');
});
