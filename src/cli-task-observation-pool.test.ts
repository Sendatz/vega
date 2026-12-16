import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { defaultWorkStorePath } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

function makeGh(root: string, storePath: string, behavior: 'batch' | 'fail' | 'change'): string {
  const bin = join(root, `fake-gh-${behavior}`);
  mkdirSync(bin, { recursive: true });
  const path = join(bin, 'gh');
  const source = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const storePath = ${JSON.stringify(storePath)};
const behavior = ${JSON.stringify(behavior)};
const changedFlag = ${JSON.stringify(join(root, `fake-gh-${behavior}`, 'changed.flag'))};
if (behavior === 'change' && !fs.existsSync(changedFlag) && ((args[0] === 'repo' && args[1] === 'view') || (args[0] === 'pr' && args[1] === 'view'))) {
    const store = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    store.items[0].title = 'Changed during observation';
    fs.writeFileSync(storePath, JSON.stringify(store, null, 2) + '\\n');
    fs.writeFileSync(changedFlag, 'changed');
}
if (args[0] === 'repo' && args[1] === 'view') {
  process.stdout.write(JSON.stringify({nameWithOwner:'org/repo',url:'https://github.com/org/repo'}));
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'graphql') {
  if (behavior === 'fail') { process.stderr.write('offline'); process.exit(1); }
  const branches = args.filter((arg) => /^b[0-9]+=/.test(arg)).map((arg) => arg.slice(arg.indexOf('=') + 1));
  const repository = {nameWithOwner:'org/repo'};
  branches.forEach((_, index) => { repository['q' + index] = {nodes:[],pageInfo:{hasNextPage:false}}; });
  process.stdout.write(JSON.stringify({data:{repository}}));
  process.exit(0);
}
process.stderr.write('unexpected gh args: ' + args.join(' '));
process.exit(1);
`;
  writeFileSync(path, source, { mode: 0o755 });
  chmodSync(path, 0o755);
  return bin;
}

function environment(fx: ReturnType<typeof makeFixture>, behavior: 'batch' | 'fail' | 'change'): NodeJS.ProcessEnv {
  const bin = makeGh(fx.root, defaultWorkStorePath(fx.stateDir()), behavior);
  return { ...fx.env, PATH: `${bin}:${fx.env.PATH ?? ''}` };
}

test('task status and next use a successful grouped remote observation for multiple open tasks', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);
  const env = environment(fx, 'batch');

  const status = await fx.run(['task', 'status', '--json'], { env });
  assert.equal(status.code, 0, status.stderr);
  const statusValue = JSON.parse(status.stdout) as { readonly observed: Readonly<Record<string, { readonly remote: { readonly available: boolean } }>>; readonly remote: { readonly available: boolean } };
  assert.equal(Object.keys(statusValue.observed).length, 2);
  assert.ok(Object.values(statusValue.observed).every(({ remote }) => remote.available));
  assert.equal(statusValue.remote.available, true);

  const next = await fx.run(['task', 'next', '--json'], { env });
  assert.equal(next.code, 0, next.stderr);
  const actions = JSON.parse(next.stdout) as readonly { readonly id: string; readonly actor: string; readonly action: string; readonly command?: string }[];
  assert.equal(actions.length, 2);
  assert.ok(actions.every(({ actor, action }) => actor !== 'none' && action.length > 0));
});

test('task next does not suggest merging when grouped remote observation fails', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);

  const next = await fx.run(['task', 'next', '--json'], { env: environment(fx, 'fail') });
  assert.equal(next.code, 0, next.stderr);
  const actions = JSON.parse(next.stdout) as readonly { readonly actor: string; readonly action: string; readonly command?: string }[];
  assert.equal(actions.length, 2);
  assert.ok(actions.every(({ action, command }) => !/merge/i.test(action) && !/task merge/.test(command ?? '')));
});

test('task next holds an item changed while grouped observation is in flight', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);

  const next = await fx.run(['task', 'next', '--json'], { env: environment(fx, 'change') });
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

  const status = await fx.run(['task', 'status', '--json'], { env: environment(fx, 'change') });
  assert.equal(status.code, 0, status.stderr);
  const value = JSON.parse(status.stdout) as { readonly observed: Readonly<Record<string, unknown>>; readonly remote: { readonly available: boolean } };
  assert.equal(value.remote.available, false);
  assert.equal(Object.hasOwn(value.observed, 'task-1'), false);
});

test('target action retries when its task changes during observation', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  const env = environment(fx, 'change');

  const check = await fx.run(['task', 'check-merge', 'task-1'], { env });
  assert.notEqual(check.code, 0);
  assert.match(check.stderr, /changed during observation.*retry|retry.*changed during observation/i);
  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as { readonly items: readonly { readonly title: string }[] };
  assert.equal(store.items[0]?.title, 'Changed during observation');
});
