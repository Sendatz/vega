import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { count, seedRepeatReviewTask } from './cli-repeat-review.test.fixture.js';

test('repeated failed reviews advise once, keep next, and stop advice after the retry limit', async (t) => {
  const { fx, env, worktree } = await seedRepeatReviewTask(t, 'Protect identifier behavior');

  const failReview = async (attempt: number, alias: boolean, reviewer: string, repro: string, invariant: string) => {
    writeFileSync(join(worktree, 'app.txt'), `version ${attempt}\n`);
    fx.git(worktree, 'add', '.');
    fx.git(worktree, 'commit', '-m', `attempt ${attempt}`);
    const checks = await fx.run(['task', 'run-checks', 'task-1'], { env });
    assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
    const summary = `Invariant: ${invariant}\nFeature: feature.identifier\nRepro: ${repro}`;
    const command = alias ? 'work' : 'task';
    const action = alias ? 'verdict' : 'record-review';
    return fx.run([
      command, action, 'task-1', '--fail', '--by', reviewer, '--evidence', `observed attempt ${attempt}`,
      '--summary', summary, ...(attempt === 2 ? ['--json'] : []),
    ], { env });
  };

  const first = await failReview(1, false, 'reviewer-a', 'old-case', 'identifier.stable');
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.stdout.includes('reviewAdvice'), false);

  const second = await failReview(2, true, 'reviewer-b', 'new-case', 'identifier.stable');
  assert.equal(second.code, 0, second.stderr);
  const secondJson = JSON.parse(second.stdout) as {
    readonly item: { readonly stage: string };
    readonly verdict: { readonly decision: string };
    readonly next: { readonly action: string; readonly command?: string };
    readonly reviewAdvice: { readonly invariant: string; readonly counterexample: string; readonly proposal: string };
  };
  assert.equal(secondJson.item.stage, 'in-progress');
  assert.equal(secondJson.verdict.decision, 'fail');
  assert.deepEqual(secondJson.reviewAdvice, {
    invariant: 'identifier.stable',
    counterexample: 'new-case',
    proposal: 'Change the API or type so that the invariant cannot be violated. Keep the failing example as a regression test.',
  }, JSON.stringify(secondJson));
  assert.ok(secondJson.next.action.length > 0);

  const third = await failReview(3, false, 'reviewer-c', 'third-case', 'identifier.stable');
  assert.equal(third.code, 0, third.stderr);
  assert.equal(third.stdout.includes('reviewAdvice'), false);
  assert.match(third.stdout.trimEnd().split('\n').at(-1) ?? '', /^next:/);
  assert.equal(count(third.stdout, /Review advice:/g), 0);
});
