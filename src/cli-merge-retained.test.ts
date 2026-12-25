import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { recoveredLandingGh } from './cli-dispatch-recovery-landing.test.fixture.js';
import { seedRepeatReviewTask } from './cli-repeat-review.test.fixture.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import { markImmediateWorkExecutor } from './runners/work.js';

test('a confirmed task merge keeps a checkout that gained a newer commit', async (t) => {
  const { fx, worktree } = await seedRepeatReviewTask(t, 'Keep the newer commit');
  const commit = (content: string) => {
    writeFileSync(join(worktree, 'app.txt'), content);
    fx.git(worktree, 'add', 'app.txt');
    fx.git(worktree, 'commit', '-m', content.trim());
    return fx.git(worktree, 'rev-parse', 'HEAD');
  };
  const reviewedHead = commit('version 1\n');
  assert.equal((await fx.run(['task', 'run-checks', 'task-1'])).code, 0);
  assert.equal((await fx.run(['task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'checked'])).code, 0);

  const branch = fx.git(worktree, 'symbolic-ref', '--short', 'HEAD');
  const gh = recoveredLandingGh(branch, reviewedHead, fx.git(fx.repo, 'rev-parse', 'main'));
  const finalRead = ['pr', 'view', '41', '--json', 'state,mergedAt,mergeCommit'];
  let newerHead = '';
  const workExecutor = markImmediateWorkExecutor((command, args, options) => {
    if (command === 'gh' && isDeepStrictEqual(args, finalRead)) newerHead = commit('version 2\n');
    return gh.workExecutor(command, args, options);
  });

  const merged = await fx.run(['task', 'merge', 'task-1', '--json'], { workExecutor });
  assert.equal(merged.code, 0, `${merged.stdout}\n${merged.stderr}`);
  const output: unknown = JSON.parse(merged.stdout);
  const landed = { stage: 'merged', landing: { prNumber: 41, mergeCommitSha: '9'.repeat(40) } };
  assert.partialDeepStrictEqual(output, { item: landed, result: { status: 'merged' }, keptWorktree: worktree });
  assert.notEqual(newerHead, reviewedHead);

  const retry = await fx.run(['task', 'merge', 'task-1', '--json'], { workExecutor });
  assert.equal(retry.code, 1, `${retry.stdout}\n${retry.stderr}`);
  assert.match(`${retry.stdout}\n${retry.stderr}`, /in stage merged/);
  assert.deepEqual(gh.calls(), gh.mergeCalls);
  assert.partialDeepStrictEqual(await loadWorkStore(defaultWorkStorePath(fx.stateDir())), { items: [landed] });

  assert.equal(fx.git(worktree, 'rev-parse', 'HEAD'), newerHead);
  assert.equal(fx.git(fx.repo, 'rev-parse', `refs/heads/${branch}`), newerHead);
  assert.equal(readFileSync(join(worktree, 'app.txt'), 'utf8'), 'version 2\n');
  assert.equal(fx.git(worktree, 'status', '--porcelain'), '');
});
