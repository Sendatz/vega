import assert from 'node:assert/strict';
import type test from 'node:test';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import { makeFixture, type RepoFixture } from './work-cli.test.fixture.js';

const guideRead = "require('node:fs').readFileSync('docs/baseline.md', 'utf8');";

export async function beginTask(fx: RepoFixture, title: string, command = [process.execPath, '-e', guideRead]) {
  const added = await fx.run(['task', 'add', title, '--change', '--owner', 'implementer']);
  assert.equal(added.code, 0, `${added.stdout}\n${added.stderr}`);
  const initial = await loadWorkStore(defaultWorkStorePath(fx.stateDir()));
  const task = initial.items[0];
  assert.ok(task);
  assert.equal(task.stage, 'created');
  const reproduced = await fx.run(['task', 'reproduce', task.id, '--accept-passing-base', '--', ...command]);
  assert.equal(reproduced.code, 0, `${reproduced.stdout}\n${reproduced.stderr}`);
  const store = await loadWorkStore(defaultWorkStorePath(fx.stateDir()));
  const current = store.items.find(({ id }) => id === task.id);
  assert.ok(current);
  assert.ok('repro' in current);
  assert.equal(current.repro.expectation, 'pass');
  assert.deepEqual(current.repro.command, command);
  return { id: task.id, worktree: task.binding.worktreeRoot };
}

export async function checkTask(
  fx: RepoFixture,
  taskId: string,
  worktree: string,
  commit: (worktree: string) => void,
  allow: boolean,
  emptyCommit = false,
) {
  commit(worktree);
  fx.git(worktree, 'add', '-A');
  fx.git(worktree, 'commit', ...(emptyCommit ? ['--allow-empty'] : []), '-m', 'scope fixture');
  assert.equal(fx.git(fx.repo, 'status', '--porcelain'), '');

  const gate = await fx.run(['task', 'run-checks', taskId]);
  const item = (await loadWorkStore(defaultWorkStorePath(fx.stateDir()))).items.find(({ id }) => id === taskId);
  assert.ok(item);
  assert.equal(item.stage, allow ? 'checks-passed' : 'in-progress', `${gate.stdout}\n${gate.stderr}`);
  if (allow) {
    assert.equal(gate.code, 0, `${gate.stdout}\n${gate.stderr}`);
    assert.match(gate.stdout, /Checks passed/);
    assert.ok('gate' in item);
    assert.ok('repro' in item);
    assert.equal(item.gate.baseSha, item.binding.baseSha);
    return;
  }
  assert.equal(gate.code, 1, `${gate.stdout}\n${gate.stderr}`);
  assert.match(gate.stdout, /Nothing exercised this change\./);
  assert.ok('lastGate' in item);
  assert.ok(item.lastGate.failing.includes('Nothing exercised this change. Run svega pack generate.'));
  assert.ok('repro' in item);
  assert.equal('gate' in item, false);
}

export function fixture(t: test.TestContext, files: Record<string, string> = {}): RepoFixture {
  return makeFixture(t, { 'docs/baseline.md': 'baseline guide\n', ...files });
}
