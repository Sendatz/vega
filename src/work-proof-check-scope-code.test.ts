import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { beginTask, checkTask, fixture } from './work-proof-check-scope.test.fixture.js';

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
