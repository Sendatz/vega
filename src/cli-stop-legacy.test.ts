import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { duringProbe, lateChecks, PROBE, project, type LateReply, type StopReply } from './cli-stop-active.test.fixture.js';
import { clearActiveRun } from './core/work.js';

async function lateReproduction(t: test.TestContext, token?: string) {
  const { fx, stored, add, stopLegacy } = project(t);
  const { worktreeRoot } = (await add('task-1')).binding;
  const replies: StopReply[] = [];
  const late = await fx.run(['task', 'reproduce', 'task-1', '--json', '--', process.execPath, '-e', PROBE], {
    workExecutor: duringProbe(async () => {
      replies.push(await stopLegacy(await stored(), token));
    }),
  });
  const [legacy] = replies;
  assert.ok(legacy, `${late.stdout}${late.stderr}`);
  assert.equal(replies.length, 1);
  assert.equal(late.code, 1);
  assert.equal(existsSync(join(worktreeRoot, 'search.js')), true);
  return { late, legacy: legacy.item, after: await stored() };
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
