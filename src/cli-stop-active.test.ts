import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  duringProbe, lateChecks, NOTE, PROBE, project, type LateReply, type StopReply,
} from './cli-stop-active.test.fixture.js';
import type { WorkItem } from './types.js';

for (const [group, reproduce] of [['task', 'reproduce'], ['work', 'repro']] as const) {
  test(`${group} stop during a reproduction ends the claim and keeps the checkout in use`, async (t) => {
    const { fx, storePath, stored, add, stop } = project(t);
    const { worktreeRoot } = (await add('task-1')).binding;
    const observed: {
      readonly claimed: WorkItem; readonly reply: StopReply; readonly stopped: WorkItem;
      readonly cwd: string; readonly usable: boolean; readonly saved: string;
    }[] = [];
    const late = await fx.run([group, reproduce, 'task-1', '--json', '--', process.execPath, '-e', PROBE], {
      workExecutor: duringProbe(async (cwd) => {
        const claimed = await stored();
        const reply = await stop(group, 'task-1');
        observed.push({
          claimed, reply, stopped: await stored(), cwd, usable: existsSync(join(cwd, 'search.js')),
          saved: readFileSync(storePath, 'utf8'),
        });
      }),
    });

    const [during] = observed;
    assert.ok(during, `${late.stdout}${late.stderr}`);
    assert.equal(observed.length, 1);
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

    assert.equal(late.code, 1);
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
  const { fx, add, stop } = project(t);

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
});
