import assert from 'node:assert/strict';

import { readFileSync, realpathSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { resolveRepoStateDir } from './core/cache.js';

import { tryCommitAllLooseSync } from './core/git.js';

import { defaultWorkStorePath } from './core/work.js';

import { git, registerSearchLimitProbe, setupPureRepo } from './cli-economics.test.fixture.js';

test('task record-review stores the task model apart from its owner and the reviewer', async (t) => {
  const { repo, env, succeed, stored } = setupPureRepo(t);
  await succeed('task', 'add', 'Update notes', '--change', '--owner', 'cheap', '--model', 'vendor-large');
  await succeed('task', 'add', 'Update docs', '--change', '--owner', 'cheap');
  const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const store = JSON.parse(readFileSync(defaultWorkStorePath(resolveRepoStateDir(commonDir, env)), 'utf8'));
  for (const [index, { id, binding }] of store.items.entries()) {
    await registerSearchLimitProbe(succeed, id);
    writeFileSync(join(binding.worktreeRoot, 'search.js'), `export const limit = ${index + 2};\n`);
    writeFileSync(join(binding.worktreeRoot, 'search.test.js'), "import test from 'node:test';\ntest('search', () => {});\n");
    if (tryCommitAllLooseSync(binding.worktreeRoot, { message: 'update search' }) === undefined) {
      git(binding.worktreeRoot, 'add', '-A');
      git(binding.worktreeRoot, 'commit', '-m', 'update search');
    }
    await succeed('task', 'run-checks', id);
    await succeed('task', 'record-review', id, '--fail', '--by', 'reviewer', '--evidence', 'verified');
  }

  assert.deepEqual(stored().map(({ targetId, model }) => [targetId, model]),
    [['cheap', 'vendor-large'], ['cheap', undefined]]);
});
