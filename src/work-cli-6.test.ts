import assert from 'node:assert/strict';

import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';

import { dirname, join } from 'node:path';

import test from 'node:test';

import { envWithoutGh, makeFixture } from './work-cli.test.fixture.js';

test('multi-repo work add isolates worktree paths per repo and detached worktree refuses symlink escape with exit 2', async (t) => {
  const fx1 = makeFixture(t);
  const offlineEnv = envWithoutGh(fx1.env, fx1.root);

  const repo2 = join(fx1.root, 'repo-two');
  mkdirSync(repo2, { recursive: true });
  const git2 = (...args: string[]) => fx1.git(repo2, ...args);
  git2('init', '-b', 'main');
  git2('config', 'user.email', 'test@example.com');
  git2('config', 'user.name', 'Test User');
  writeFileSync(join(repo2, 'app.js'), 'export const two = 2;\n');
  git2('add', '.');
  git2('commit', '-m', 'init repo two');

  const add1 = await fx1.run(['work', 'add', 'Repo 1 item', '--bug', '--owner', 'ana', '--json'], { env: offlineEnv });
  assert.equal(add1.code, 0, add1.stderr);
  const add2 = await fx1.run(['work', 'add', 'Repo 2 item', '--bug', '--owner', 'ana', '--json'], { cwd: repo2, env: offlineEnv });
  assert.equal(add2.code, 0, add2.stderr);

  const item1 = JSON.parse(add1.stdout).item;
  const item2 = JSON.parse(add2.stdout).item;
  assert.equal(item1.id, 'task-1');
  assert.equal(item2.id, 'task-1');
  assert.notEqual(item1.binding.worktreeRoot, item2.binding.worktreeRoot);

  const wt1 = item1.binding.worktreeRoot as string;
  writeFileSync(join(wt1, 'dirty.txt'), 'dirty\n');
  const outside = join(fx1.root, 'outside-cache');
  mkdirSync(outside, { recursive: true });
  const repoCacheWorktrees = join(dirname(fx1.stateDir()), 'worktrees');
  rmSync(repoCacheWorktrees, { recursive: true, force: true });
  const extWt = join(fx1.root, 'ext-wt-sec');
  fx1.git(fx1.repo, 'worktree', 'add', '-b', 'feat/sec', extWt, 'main');
  writeFileSync(join(extWt, 'dirty.txt'), 'dirty\n');
  const addExt = await fx1.run(
    ['work', 'add', 'Escape check', '--bug', '--owner', 'ana', '--worktree', extWt, '--json'],
    { env: offlineEnv },
  );
  assert.equal(addExt.code, 0, addExt.stderr);
  const extId = JSON.parse(addExt.stdout).item.id as string;
  symlinkSync(outside, repoCacheWorktrees);

  const escaped = await fx1.run(
    ['work', 'repro', extId, '--', process.execPath, '-e', 'process.exit(2)'],
    { env: offlineEnv },
  );
  assert.equal(escaped.code, 2, `expected exit 2, got ${escaped.code}: ${escaped.stdout} ${escaped.stderr}`);
  assert.match(`${escaped.stdout}\n${escaped.stderr}`, /outside the cache root/i);
});
