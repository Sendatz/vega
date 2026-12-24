import assert from 'node:assert/strict';
import test from 'node:test';
import { githubExecutor } from './cli-task-observation-pool.test.fixture.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('task status and next use a successful grouped remote observation for multiple open tasks', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);
  const requests: (readonly string[])[] = [];
  const workExecutor = githubExecutor(fx, 'batch', (branches) => requests.push(branches));

  const status = await fx.run(['task', 'status', '--json'], { workExecutor });
  assert.equal(status.code, 0, status.stderr);
  const statusValue = JSON.parse(status.stdout) as { readonly observed: Readonly<Record<string, { readonly remote: { readonly available: boolean } }>>; readonly remote: { readonly available: boolean } };
  assert.equal(Object.keys(statusValue.observed).length, 2);
  assert.ok(Object.values(statusValue.observed).every(({ remote }) => remote.available));
  assert.equal(statusValue.remote.available, true);

  const next = await fx.run(['task', 'next', '--json'], { workExecutor });
  assert.equal(next.code, 0, next.stderr);
  assert.deepEqual(requests, [['svega/task-1', 'svega/task-2'], ['svega/task-1', 'svega/task-2']]);
  const actions = JSON.parse(next.stdout) as readonly { readonly id: string; readonly actor: string; readonly action: string; readonly command?: string }[];
  assert.equal(actions.length, 2);
  assert.ok(actions.every(({ actor, action }) => actor !== 'none' && action.length > 0));
});

test('task next does not suggest merging when grouped remote observation fails', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);

  const next = await fx.run(['task', 'next', '--json'], { workExecutor: githubExecutor(fx, 'fail') });
  assert.equal(next.code, 0, next.stderr);
  const actions = JSON.parse(next.stdout) as readonly { readonly actor: string; readonly action: string; readonly command?: string }[];
  assert.equal(actions.length, 2);
  assert.ok(actions.every(({ action, command }) => !/merge/i.test(action) && !/task merge/.test(command ?? '')));
});
