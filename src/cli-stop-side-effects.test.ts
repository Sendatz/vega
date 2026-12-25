import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { duringRun, project, REPRODUCTION } from './cli-stop-active.test.fixture.js';
import { clearActiveRun } from './core/work.js';
import type { WorkItem } from './types.js';

type DuringRun = (claimed: WorkItem, task: ReturnType<typeof project>) => Promise<WorkItem>;
type SideEffectReply = Readonly<{ id: string; error: string; modifiedPaths: readonly string[]; next: string }>;

const CHANGED = 'export const empty = [];\n';
const UNREADABLE = '{"version":2}\n';

async function sideEffects(t: test.TestContext, act: DuringRun, next = 'svega task status') {
  const task = project(t);
  const { worktreeRoot } = (await task.add('task-1')).binding;
  const { during: expected, late } = await duringRun(task, ['task', 'reproduce', ...REPRODUCTION], async (cwd) => {
    writeFileSync(join(cwd, 'search.js'), CHANGED);
    return act(await task.stored(), task);
  });
  const reply: SideEffectReply = JSON.parse(late.stdout);
  assert.equal(reply.id, 'task-1');
  assert.equal(reply.error, 'The base command modified tracked files: search.js');
  assert.deepEqual(reply.modifiedPaths, ['search.js']);
  assert.equal(readFileSync(join(worktreeRoot, 'search.js'), 'utf8'), CHANGED);
  assert.equal(reply.next, next);
  return { task, expected, worktreeRoot };
}

test('side effects in an open task release the claim and advise a re-run', async (t) => {
  const retry = 'discard or isolate the command side effects, then re-run svega task reproduce task-1 -- <command>';
  const { task, expected } = await sideEffects(t, async (claimed) => clearActiveRun(claimed), retry);
  assert.equal(expected.stage, 'created');
  assert.deepEqual(await task.stored(), expected);
});

test('side effects after a stop keep the changed checkout and advise no re-run', async (t) => {
  const kept: (string | undefined)[] = [];
  const { task, expected, worktreeRoot } = await sideEffects(t, async (_claimed, { stop }) => {
    const { item, keptWorktree } = await stop('task', 'task-1');
    kept.push(keptWorktree);
    return item;
  });
  assert.deepEqual(kept, [worktreeRoot]);
  assert.equal(expected.stage, 'stopped');
  assert.equal('activeRun' in expected, false);
  assert.equal('repro' in expected, false);
  assert.deepEqual(await task.stored(), expected);
});

test('side effects clear their own claim from a legacy stopped entry without advising a re-run', async (t) => {
  const { task, expected } = await sideEffects(t, async (claimed, { stopLegacy }) => (
    clearActiveRun((await stopLegacy(claimed)).item)));
  assert.deepEqual(await task.stored(), expected);
});

test('side effects advise no re-run while another run owns the open task', async (t) => {
  const { task, expected } = await sideEffects(t, async (claimed, { save }) => {
    const { activeRun } = claimed;
    assert.ok(activeRun);
    const item: WorkItem = { ...claimed, activeRun: { ...activeRun, token: 'other' } };
    await save(item);
    return item;
  });
  assert.deepEqual(await task.stored(), expected);
});

test('side effects advise no re-run when the claim cannot be released', async (t) => {
  const { task } = await sideEffects(t, async (claimed, { storePath }) => {
    writeFileSync(storePath, UNREADABLE);
    return claimed;
  });
  assert.equal(readFileSync(task.storePath, 'utf8'), UNREADABLE);
});
