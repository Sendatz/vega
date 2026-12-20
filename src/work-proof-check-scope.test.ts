import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import { beginTask, checkTask, fixture } from './work-proof-check-scope.test.fixture.js';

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
