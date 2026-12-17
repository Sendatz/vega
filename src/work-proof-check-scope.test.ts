import assert from 'node:assert/strict';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import { makeFixture, type RepoFixture } from './work-cli.test.fixture.js';

const guideRead = "require('node:fs').readFileSync('docs/baseline.md', 'utf8');";

async function beginTask(fx: RepoFixture, title: string, command = [process.execPath, '-e', guideRead]) {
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

async function checkTask(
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

function fixture(t: test.TestContext, files: Record<string, string> = {}): RepoFixture {
  return makeFixture(t, { 'docs/baseline.md': 'baseline guide\n', ...files });
}

test('task run-checks accepts a changed guide using the bound worktree diff', async (t) => {
  const fx = fixture(t, { 'docs/guide.md': 'before\n' });
  const task = await beginTask(fx, 'Update guide');
  const baseSha = fx.git(fx.repo, 'rev-parse', 'main');
  mkdirSync(join(fx.repo, 'src'), { recursive: true });
  writeFileSync(join(fx.repo, 'src/trunk-only.js'), 'exports.value = 1;\n');
  fx.git(fx.repo, 'add', '-A');
  fx.git(fx.repo, 'commit', '-m', 'advance target branch');
  await checkTask(fx, task.id, task.worktree, (worktree) => writeFileSync(join(worktree, 'docs/guide.md'), 'after\n'), true);
  const item = (await loadWorkStore(defaultWorkStorePath(fx.stateDir()))).items[0];
  assert.ok(item);
  assert.equal(item.binding.baseSha, baseSha);
  assert.equal(fx.git(fx.repo, 'status', '--porcelain'), '');
});

test('task run-checks refuses a mixed guide and code change without code proof', async (t) => {
  const fx = fixture(t, { 'docs/guide.md': 'before\n', 'src/app.js': 'exports.value = 1;\n' });
  const task = await beginTask(fx, 'Update guide and code');
  await checkTask(fx, task.id, task.worktree, (worktree) => {
    writeFileSync(join(worktree, 'docs/guide.md'), 'after\n');
    writeFileSync(join(worktree, 'src/app.js'), 'exports.value = 2;\n');
  }, false);
});

test('task run-checks refuses both paths of a code-to-guide move', async (t) => {
  const fx = fixture(t, { 'src/guide.md': 'before\n' });
  const task = await beginTask(fx, 'Move code file to guide');
  await checkTask(fx, task.id, task.worktree, (worktree) => renameSync(join(worktree, 'src/guide.md'), join(worktree, 'docs/guide.md')), false);
});

test('task run-checks refuses both paths of a guide-to-code move', async (t) => {
  const fx = fixture(t, { 'docs/guide.md': 'before\n' });
  const task = await beginTask(fx, 'Move guide to code');
  await checkTask(fx, task.id, task.worktree, (worktree) => {
    mkdirSync(join(worktree, 'src'), { recursive: true });
    renameSync(join(worktree, 'docs/guide.md'), join(worktree, 'src/guide.md'));
  }, false);
});

test('task run-checks refuses an empty commit without a known changed path', async (t) => {
  const fx = fixture(t);
  const task = await beginTask(fx, 'Empty change');
  await checkTask(fx, task.id, task.worktree, () => undefined, false, true);
});

test('task run-checks accepts a code change with a successful Node test proof', async (t) => {
  const fx = fixture(t, {
    'src/app.js': 'exports.value = 1;\n',
    'app.test.cjs': "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { value } = require('./src/app.js');\ntest('value is positive', () => assert.ok(value > 0));\n",
  });
  const task = await beginTask(fx, 'Change code with a test', [process.execPath, '--test', 'app.test.cjs']);
  await checkTask(fx, task.id, task.worktree, (worktree) => writeFileSync(join(worktree, 'src/app.js'), 'exports.value = 2;\n'), true);
});
