import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { seedRepeatReviewTask } from './cli-repeat-review.test.fixture.js';

test('latest plain-text review advice preserves spaces and printable content while filtering bidi controls', async (t) => {
  const { fx, env, worktree } = await seedRepeatReviewTask(t, 'Preserve the latest counterexample');

  let review = undefined;
  for (const [attempt, latest] of [[1, false], [2, true]] as const) {
    writeFileSync(join(worktree, 'app.txt'), `version ${attempt}\n`);
    fx.git(worktree, 'add', '.');
    fx.git(worktree, 'commit', '-m', `attempt ${attempt}`);
    const checks = await fx.run(['task', 'run-checks', 'task-1'], { env });
    assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
    review = await fx.run([
      'task', 'record-review', 'task-1', '--fail', '--by', `reviewer-${attempt}`, '--evidence', `observed ${attempt}`,
      '--summary', `Invariant: identifier.safe\nFeature: feature.identifier\nRepro: ${latest ? 'a  b\u202eVISIBLE' : 'old-case'}`,
    ], { env });
    assert.equal(review.code, 0, review.stderr);
  }

  assert.ok(review);
  const start = review.stdout.indexOf('Review advice:');
  const end = review.stdout.indexOf('\nnext:', start);
  assert.notEqual(start, -1, review.stdout);
  assert.notEqual(end, -1, review.stdout);
  const advisory = review.stdout.slice(start, end);
  assert.ok(advisory.includes('counterexample: "a  b VISIBLE"'), advisory);
  assert.equal(advisory.includes('\u202e'), false);
});
