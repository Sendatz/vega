import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { seedRepeatReviewTask } from './cli-repeat-review.test.fixture.js';

test('different failed-review invariants do not produce advice', async (t) => {
  const { fx, env, worktree } = await seedRepeatReviewTask(t, 'Keep separate invariants');

  for (const [attempt, invariant] of [[1, 'invariant.first'], [2, 'invariant.second']] as const) {
    writeFileSync(join(worktree, 'app.txt'), `version ${attempt}\n`);
    fx.git(worktree, 'add', '.');
    fx.git(worktree, 'commit', '-m', `attempt ${attempt}`);
    const checks = await fx.run(['task', 'run-checks', 'task-1'], { env });
    assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
    const review = await fx.run([
      'task', 'record-review', 'task-1', '--fail', '--by', `reviewer-${attempt}`, '--evidence', 'observed',
      '--summary', `Invariant: ${invariant}\nFeature: feature\nRepro: case-${attempt}`, '--json',
    ], { env });
    assert.equal(review.code, 0, review.stderr);
    const payload = JSON.parse(review.stdout) as Record<string, unknown>;
    assert.equal(Object.hasOwn(payload, 'reviewAdvice'), false);
  }

  writeFileSync(join(worktree, 'app.txt'), 'version 3\n');
  fx.git(worktree, 'add', '.');
  fx.git(worktree, 'commit', '-m', 'attempt 3');
  const checks = await fx.run(['task', 'run-checks', 'task-1'], { env });
  assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
  const passed = await fx.run(['task', 'record-review', 'task-1', '--pass', '--by', 'reviewer-c', '--evidence', 'verified', '--json'], { env });
  assert.equal(passed.code, 0, passed.stderr);
  assert.equal(Object.hasOwn(JSON.parse(passed.stdout) as Record<string, unknown>, 'reviewAdvice'), false);
});
