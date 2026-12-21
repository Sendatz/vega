import assert from 'node:assert/strict';

import { mkdirSync, readFileSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { defaultWorkStorePath } from './core/work.js';

import { envWithoutGh, makeFixture } from './work-cli.test.fixture.js';

import { lastNonEmptyLine } from './work-cli-ext.test.fixture.js';

test('external worktree binding, custom branch, duplicate branch refusal, and detached HEAD refusal', async (t) => {
  const fx = makeFixture(t);
  const offlineEnv = envWithoutGh(fx.env, fx.root);

  const extWt = join(fx.root, 'ext-wt');
  fx.git(fx.repo, 'worktree', 'add', '-b', 'feat/ext', extWt, 'main');

  const addedExt = await fx.run(['work', 'add', 'External work', '--change', '--worktree', extWt, '--owner', 'ana'], { env: offlineEnv });
  assert.equal(addedExt.code, 0, addedExt.stderr);
  assert.match(addedExt.stdout, /Created task-1  External work \(change\)/);
  assert.match(addedExt.stdout, /Branch  feat\/ext/);

  const dupBranch = await fx.run(['work', 'add', 'Dup branch', '--change', '--branch', 'feat/ext', '--owner', 'ana'], { env: offlineEnv });
  assert.notEqual(dupBranch.code, 0);
  assert.match(dupBranch.stderr, /Branch feat\/ext is bound to task-1\./);

  const customBranch = await fx.run(['work', 'add', 'Custom branch', '--change', '--branch', 'feat/custom', '--owner', 'ana'], { env: offlineEnv });
  assert.equal(customBranch.code, 0, customBranch.stderr);
  assert.match(customBranch.stdout, /Created task-2  Custom branch \(change\)/);
  assert.match(customBranch.stdout, /Branch  feat\/custom/);

  const detachedWt = join(fx.root, 'detached-wt');
  fx.git(fx.repo, 'worktree', 'add', '--detach', detachedWt, 'main');
  const detachedRes = await fx.run(['work', 'add', 'Detached', '--change', '--worktree', detachedWt, '--owner', 'ana'], { env: offlineEnv });
  assert.notEqual(detachedRes.code, 0);
  assert.match(detachedRes.stderr, /must be checked out on a branch/);
});

test('edge cases: repro modifying tracked files refused without revert, status surfaces open work, non-git repo refused', async (t) => {
  const fx = makeFixture(t, { 'tracked.txt': 'original\n' });
  const offlineEnv = envWithoutGh(fx.env, fx.root);

  const outside = join(fx.root, 'outside');
  mkdirSync(outside);
  const outsideRes = await fx.run(['work', 'status'], { cwd: outside, env: offlineEnv });
  assert.notEqual(outsideRes.code, 0);
  assert.match(outsideRes.stderr, /Run svega task inside a Git repository\./);

  await fx.run(['work', 'add', 'Dirty repro', '--bug', '--owner', 'ana'], { env: offlineEnv });
  const dirtyRepro = await fx.run([
    'work', 'repro', 'task-1', '--', process.execPath, '-e',
    "require('node:fs').writeFileSync('tracked.txt', 'mutated\\n'); process.exit(2);",
  ], { env: offlineEnv });
  assert.equal(dirtyRepro.code, 1);
  assert.match(dirtyRepro.stdout, /The base command modified tracked files: tracked\.txt/);
  assert.match(lastNonEmptyLine(dirtyRepro.stdout), /^next: /);

  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt = store.items[0].binding.worktreeRoot;
  assert.equal(store.items[0].stage, 'created');
  assert.equal(readFileSync(join(wt, 'tracked.txt'), 'utf8'), 'mutated\n');

  const statusRes = await fx.run(['status'], { env: offlineEnv });
  assert.equal(statusRes.code, 0, statusRes.stderr);
  assert.match(statusRes.stdout, /Open task  task-1  Dirty repro · Created/);
});
