import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  duringRun, lateChecks, NOTE, project, REPRODUCTION, type LateReply,
} from './cli-stop-active.test.fixture.js';
import { claimActiveRun, pidIsAlive } from './core/work.js';

for (const [group, reproduce] of [['task', 'reproduce'], ['work', 'repro']] as const) {
  test(`${group} stop during a reproduction ends the claim and keeps the checkout in use`, async (t) => {
    const task = project(t);
    const { storePath, stored, add, stop } = task;
    const { worktreeRoot } = (await add('task-1')).binding;
    const { during, late } = await duringRun(task, [group, reproduce, ...REPRODUCTION], async (cwd) => {
      const claimed = await stored();
      const reply = await stop(group, 'task-1');
      return {
        claimed, reply, stopped: await stored(), cwd, usable: existsSync(join(cwd, 'search.js')),
        saved: readFileSync(storePath, 'utf8'),
      };
    });

    assert.equal(during.claimed.activeRun?.kind, 'repro');
    assert.equal(during.cwd, worktreeRoot);
    assert.equal(during.usable, true);
    assert.equal(during.reply.keptWorktree, worktreeRoot);

    const { stopped } = during;
    assert.ok(stopped.stage === 'stopped', stopped.stage);
    assert.equal('activeRun' in stopped, false);
    assert.equal(stopped.stoppedFrom, 'created');
    assert.deepEqual(stopped.stop, { reason: 'user-requested-stop', note: NOTE, at: stopped.updatedAt });
    assert.deepEqual(stopped.history, [...during.claimed.history, {
      at: stopped.updatedAt, from: 'created', to: 'stopped', cause: 'stop', note: `user-requested-stop: ${NOTE}`,
    }]);
    assert.deepEqual(during.reply.item, stopped);

    const refused: LateReply = JSON.parse(late.stdout);
    assert.match(refused.error, /Cannot reproduce task-1 in stage stopped/);
    assert.equal(refused.next, 'svega task status');
    assert.deepEqual(refused.item, stopped);
    assert.deepEqual(await stored(), stopped);
    assert.equal(readFileSync(storePath, 'utf8'), during.saved);
    assert.equal(existsSync(join(worktreeRoot, 'search.js')), true);
  });
}

test('work stop during full checks publishes no late proof', async (t) => {
  const { stopped, kept, worktreeRoot } = await lateChecks(t, ['work', 'gate'], ({ stop }) => stop('work', 'task-1'));
  assert.equal('activeRun' in stopped, false);
  assert.equal(kept, worktreeRoot);
});

test('an idle stop releases a clean checkout and retains changed or user-owned ones', async (t) => {
  const { fx, stored, add, stop, save } = project(t);

  const clean = (await add('task-1')).binding.worktreeRoot;
  assert.equal(existsSync(clean), true);
  assert.equal((await stop('task', 'task-1')).keptWorktree, undefined);
  assert.equal(existsSync(clean), false);

  const changed = (await add('task-2')).binding.worktreeRoot;
  writeFileSync(join(changed, 'search.js'), 'export const empty = [];\n');
  assert.equal((await stop('work', 'task-2')).keptWorktree, changed);
  assert.equal(existsSync(join(changed, 'search.js')), true);

  const owned = join(fx.root, 'owned');
  fx.git(fx.repo, 'worktree', 'add', '-b', 'feat/owned', owned, 'main');
  assert.equal((await add('task-3', '--worktree', owned)).binding.ownership, 'external');
  assert.equal((await stop('task', 'task-3')).keptWorktree, undefined);
  assert.equal(existsSync(join(owned, 'search.js')), true);

  const deadPid = 2_147_483_647;
  const abandoned = await add('task-4');
  assert.equal(pidIsAlive(deadPid), false);
  await save(claimActiveRun(abandoned, 'repro', deadPid, 'dead-run', abandoned.updatedAt));
  assert.equal((await stored('task-4')).activeRun?.pid, deadPid);
  assert.equal(existsSync(abandoned.binding.worktreeRoot), true);
  const released = await stop('task', 'task-4');
  assert.equal(released.keptWorktree, undefined);
  assert.equal(released.item.stage, 'stopped');
  assert.equal('activeRun' in released.item, false);
  assert.deepEqual(await stored('task-4'), released.item);
  assert.equal(existsSync(abandoned.binding.worktreeRoot), false);
});
