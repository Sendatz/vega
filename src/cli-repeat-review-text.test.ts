import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { count, seedRepeatReviewTask } from './cli-repeat-review.test.fixture.js';

test('plain text repeats advice once and preserves the final next line', async (t) => {
  const { fx, env, worktree } = await seedRepeatReviewTask(t, 'Format safe review advice');

  for (const [attempt, reviewer] of [[1, 'reviewer-a'], [2, 'reviewer-b']] as const) {
    writeFileSync(join(worktree, 'app.txt'), `version ${attempt}\n`);
    fx.git(worktree, 'add', '.');
    fx.git(worktree, 'commit', '-m', `attempt ${attempt}`);
    const checks = await fx.run(['task', 'run-checks', 'task-1'], { env });
    assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
    const review = await fx.run([
      'task', 'record-review', 'task-1', '--fail', '--by', reviewer, '--evidence', `observed ${attempt}`,
      '--summary', `Invariant: identifier.safe\nRepro: case\u202e${attempt}`,
    ], { env });
    assert.equal(review.code, 0, review.stderr);
    if (attempt === 2) {
      assert.equal(count(review.stdout, /Review advice:/g), 1);
      assert.equal(review.stdout.includes('\u202e'), false);
      assert.match(review.stdout.trimEnd().split('\n').at(-1) ?? '', /^next:/);
      assert.ok(review.stdout.includes('counterexample: "case 1"') || review.stdout.includes('counterexample: "case 2"'));
    }
  }
});
