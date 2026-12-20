import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { beginTask, checkTask, fixture } from './work-proof-check-scope.test.fixture.js';

test('task run-checks refuses a mixed guide and code change without code proof', async (t) => {
  const fx = fixture(t, { 'docs/guide.md': 'before\n', 'src/app.js': 'exports.value = 1;\n' });
  const task = await beginTask(fx, 'Update guide and code');
  await checkTask(fx, task.id, task.worktree, (worktree) => {
    writeFileSync(join(worktree, 'docs/guide.md'), 'after\n');
    writeFileSync(join(worktree, 'src/app.js'), 'exports.value = 2;\n');
  }, false);
});
