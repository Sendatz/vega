import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { githubExecutor } from './cli-task-observation-pool.test.fixture.js';
import { defaultWorkStorePath } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('task next holds an item changed while grouped observation is in flight', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);

  const next = await fx.run(['task', 'next', '--json'], { workExecutor: githubExecutor(fx, 'change') });
  assert.equal(next.code, 0, next.stderr);
  const actions = JSON.parse(next.stdout) as readonly { readonly id: string; readonly title: string; readonly actor: string; readonly action: string; readonly command?: string }[];
  const changed = actions.find(({ title }) => title === 'Changed during observation');
  assert.equal(changed?.actor, 'none');
  assert.match(changed?.action ?? '', /changed during observation.*retry/i);
  assert.equal(changed?.command, undefined);
});

test('task status marks the remote summary unavailable when a task changes during observation', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);

  const status = await fx.run(['task', 'status', '--json'], { workExecutor: githubExecutor(fx, 'change') });
  assert.equal(status.code, 0, status.stderr);
  const value = JSON.parse(status.stdout) as { readonly observed: Readonly<Record<string, unknown>>; readonly remote: { readonly available: boolean } };
  assert.equal(value.remote.available, false);
  assert.equal(Object.hasOwn(value.observed, 'task-1'), false);
});

test('target action retries when its task changes during observation', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  const workExecutor = githubExecutor(fx, 'change');

  const check = await fx.run(['task', 'check-merge', 'task-1'], { workExecutor });
  assert.notEqual(check.code, 0);
  assert.match(check.stderr, /changed during observation.*retry|retry.*changed during observation/i);
  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as { readonly items: readonly { readonly title: string }[] };
  assert.equal(store.items[0]?.title, 'Changed during observation');
});
