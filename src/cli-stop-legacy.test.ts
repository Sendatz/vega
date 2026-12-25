import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { duringRun, lateChecks, project, REPRODUCTION, type LateReply } from './cli-stop-active.test.fixture.js';
import { clearActiveRun } from './core/work.js';

async function lateReproduction(t: test.TestContext, token?: string) {
  const task = project(t);
  const { worktreeRoot } = (await task.add('task-1')).binding;
  const { during, late } = await duringRun(task, ['task', 'reproduce', ...REPRODUCTION], async () => (
    task.stopLegacy(await task.stored(), token)));
  assert.equal(existsSync(join(worktreeRoot, 'search.js')), true);
  return { late, legacy: during.item, after: await task.stored() };
}

test('a legacy stopped entry that still names its live check run publishes no late proof', async (t) => {
  const { stopped, kept } = await lateChecks(t, ['task', 'run-checks'], ({ stopLegacy }, claimed) => stopLegacy(claimed));
  assert.equal('activeRun' in stopped, true);
  assert.equal(kept, undefined);
});

test('a late reproduction clears its own claim from a legacy stopped entry', async (t) => {
  const { late, legacy, after } = await lateReproduction(t);
  const refused: LateReply = JSON.parse(late.stdout);
  assert.match(refused.error, /Cannot reproduce task-1 in stage stopped/);
  assert.equal(refused.next, 'svega task status');
  assert.deepEqual(refused.item, clearActiveRun(legacy));
  assert.deepEqual(after, clearActiveRun(legacy));
});

test('a late reproduction leaves a legacy stopped entry claimed by another run unchanged', async (t) => {
  const { late, legacy, after } = await lateReproduction(t, 'other');
  assert.match(late.stderr, /task-1 active run state changed concurrently/);
  assert.doesNotMatch(`${late.stdout}${late.stderr}`, /re-run/);
  assert.equal(after.activeRun?.token, 'other');
  assert.deepEqual(after, legacy);
});
