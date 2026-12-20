import assert from 'node:assert/strict';

import { readFileSync, realpathSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { resolveRepoStateDir } from './core/cache.js';

import { tryCommitAllLooseSync } from './core/git.js';

import { defaultWorkStorePath } from './core/work.js';

import { git, registerSearchLimitProbe, setupPureRepo } from './cli-economics.test.fixture.js';

test('task record-review records one sample per review into the default store', async (t) => {
  const { repo, env, succeed, stored } = setupPureRepo(t);
  await succeed('task', 'add', 'Update notes', '--change', '--owner', 'cheap');
  await registerSearchLimitProbe(succeed, 'task-1');
  const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const store = JSON.parse(readFileSync(defaultWorkStorePath(resolveRepoStateDir(commonDir, env)), 'utf8'));
  const worktree: string = store.items[0].binding.worktreeRoot;
  const review = async (content: string, decision: string) => {
    writeFileSync(join(worktree, 'search.js'), content);
    writeFileSync(join(worktree, 'search.test.js'), "import test from 'node:test';\ntest('search', () => {});\n");
    if (tryCommitAllLooseSync(worktree, { message: 'update search' }) === undefined) {
      git(worktree, 'add', '-A');
      git(worktree, 'commit', '-m', 'update search');
    }
    await succeed('task', 'run-checks', 'task-1');
    await succeed('task', 'record-review', 'task-1', decision, '--by', 'reviewer', '--evidence', 'verified');
  };

  await review('export const limit = 2;\n', '--fail');
  await review('export const limit = 3;\n', '--fail');
  await review('export const limit = 4;\n', '--pass');

  assert.deepEqual(stored().map(({ attempt, passed, targetId }) => [attempt, passed, targetId]),
    [[1, false, 'cheap'], [2, false, 'cheap'], [3, true, 'cheap']]);
  const [summary] = JSON.parse(await succeed('agents', 'economics', '--json')).economics;
  assert.equal(summary.totalRuns, 3);
  assert.equal(summary.passedRuns, 1);
});
