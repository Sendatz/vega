import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { recoveredLandingGh } from './cli-dispatch-recovery-landing.test.fixture.js';
import { seedRepeatReviewTask } from './cli-repeat-review.test.fixture.js';
import { reconcileObservedSnapshot } from './cli-work-snapshot.js';
import { decodeWorkStore, defaultWorkStorePath } from './core/work.js';
import { markImmediateWorkExecutor, type WorkExecutor } from './runners/work.js';

test('task merge finishes cleanup when status records the same landing first', async (t) => {
  const { fx, worktree } = await seedRepeatReviewTask(t, 'One observed completion');
  const storePath = defaultWorkStorePath(fx.stateDir());
  writeFileSync(join(worktree, 'app.txt'), 'version 1\n');
  fx.git(worktree, 'add', 'app.txt');
  fx.git(worktree, 'commit', '-m', 'implement');
  const head = fx.git(worktree, 'rev-parse', 'HEAD');
  const gh = recoveredLandingGh('svega/task-1', head, fx.git(fx.repo, 'rev-parse', 'main'));
  const observedAt = '2099-01-01T00:00:00.000Z';
  const landing = { mergeCommitSha: '9'.repeat(40), mergedAt: '2026-01-01T06:00:00.000Z' };
  const lastRead = ['pr', 'view', '41', '--json', 'state,mergedAt,mergeCommit'];
  let recorded = '';

  const recordLanding = () => {
    const store = decodeWorkStore(JSON.parse(readFileSync(storePath, 'utf8')));
    assert.ok(store);
    const snapshot = reconcileObservedSnapshot(store, store.items, {
      'task-1': {
        worktreeExists: true, branchHeadSha: head, clean: true,
        remote: { available: true, pr: { number: 41, state: 'merged', headSha: head, ci: 'passing', ...landing } },
      },
    }, observedAt);
    recorded = JSON.stringify(snapshot.store);
    writeFileSync(storePath, recorded);
  };
  const workExecutor = markImmediateWorkExecutor((command, args, options) => {
    if (command === 'gh' && isDeepStrictEqual(args, lastRead)) recordLanding();
    return gh.workExecutor(command, args, options);
  });
  const succeed = async (args: readonly string[], options: { readonly workExecutor?: WorkExecutor } = {}) => {
    const result = await fx.run([...args, '--json'], options);
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}${result.stderr}`);
    return result.stdout;
  };

  await succeed(['task', 'run-checks', 'task-1']);
  await succeed(['task', 'status'], { workExecutor });
  await succeed(['task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'checked']);
  assert.equal(existsSync(worktree), true);
  const merged: unknown = JSON.parse(await succeed(['task', 'merge', 'task-1'], { workExecutor }));

  assert.equal(readFileSync(storePath, 'utf8'), recorded);
  const item = decodeWorkStore(JSON.parse(recorded))?.items[0];
  assert.ok(item);
  assert.partialDeepStrictEqual(merged, { item, result: { status: 'merged' } });
  assert.partialDeepStrictEqual(item, { stage: 'merged', pr: 41, landing: { prNumber: 41, ...landing } });
  assert.deepEqual(item.history.filter(({ to }) => to === 'merged'), [
    { at: observedAt, from: 'review-passed', to: 'merged', cause: 'observed' },
  ]);
  assert.deepEqual(gh.calls(), [...gh.heldCalls, ...gh.mergeCalls]);
  assert.equal(existsSync(worktree), false);
  assert.equal(fx.git(fx.repo, 'worktree', 'list', '--porcelain').includes(worktree), false);
});
