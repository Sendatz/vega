import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { seedRepeatReviewTask } from './cli-repeat-review.test.fixture.js';

test('latest JSON review advice preserves spaces and printable content while filtering bidi controls', async (t) => {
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
      '--json',
    ], { env });
    assert.equal(review.code, 0, review.stderr);
  }

  assert.ok(review);
  const payload = JSON.parse(review.stdout) as {
    readonly reviewAdvice: { readonly invariant: string; readonly counterexample: string; readonly proposal: string };
  };
  assert.deepEqual(payload.reviewAdvice, {
    invariant: 'identifier.safe',
    counterexample: 'a  b VISIBLE',
    proposal: 'Change the API or type so that the invariant cannot be violated. Keep the failing example as a regression test.',
  }, review.stdout);
  assert.equal(payload.reviewAdvice.counterexample.includes('\u202e'), false);
});
