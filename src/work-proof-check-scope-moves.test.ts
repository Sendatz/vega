import { mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { beginTask, checkTask, fixture } from './work-proof-check-scope.test.fixture.js';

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
