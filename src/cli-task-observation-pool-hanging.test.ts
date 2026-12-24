import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { githubExecutor, makeMergedObsPoolFixture } from './cli-task-observation-pool.test.fixture.js';
import { runCliInProcess } from './cli-test-runner.test.fixture.js';
import { defaultWorkStorePath } from './core/work.js';
import { markImmediateWorkExecutor } from './runners/work.js';

test('task status and next do not record a local merge with multiple open tasks and hanging gh', async (t) => {
  const fx = await makeMergedObsPoolFixture(t);
  const storePath = defaultWorkStorePath(fx.stateDir());
  const env = fx.env;
  const github = githubExecutor(fx, 'hanging');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  let seenHangs = 0;
  const hangingExecutor = markImmediateWorkExecutor((cmd, args, opts) => {
    if (cmd === 'gh' && args[0] === 'api' && args[1] === 'graphql') {
      seenHangs += 1;
      queueMicrotask(() => t.mock.timers.tick(5_100));
      return new Promise(() => {});
    }
    return github(cmd, args, opts);
  });

  const next = await runCliInProcess(['--cwd', fx.repo, '--home', fx.home, 'task', 'next', '--json'], {
    cwd: fx.repo,
    env,
    workExecutor: hangingExecutor,
  });
  assert.equal(next.code, 0, next.stderr);
  const actions = JSON.parse(next.stdout) as readonly { readonly id: string; readonly actor: string; readonly action: string; readonly command?: string }[];
  assert.ok(actions.some(({ id }) => id === 'task-2'));
  assert.equal(actions.some(({ id }) => id === 'task-1'), true);
  assert.ok(actions.every(({ command }) => !/pr create|task merge/.test(command ?? '')));
  const held = actions.find(({ id }) => id === 'task-1');
  assert.equal(held?.actor, 'none');
  assert.equal(held?.command, undefined);
  assert.match(held?.action ?? '', /unavailable.*retry/i);

  const status = await runCliInProcess(['--cwd', fx.repo, '--home', fx.home, 'task', 'status', '--json'], {
    cwd: fx.repo,
    env,
    workExecutor: hangingExecutor,
  });
  assert.equal(status.code, 0, status.stderr);
  const value = JSON.parse(status.stdout) as { readonly remote: { readonly available: boolean } };
  assert.equal(value.remote.available, false);
  const stored = JSON.parse(readFileSync(storePath, 'utf8')) as { readonly items: readonly { readonly stage: string }[] };
  assert.equal(stored.items[0]?.stage, 'review-passed');
  assert.notEqual(stored.items[1]?.stage, 'merged');
  assert.equal(seenHangs, 2);
});
