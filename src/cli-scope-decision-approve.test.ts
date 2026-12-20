import assert from 'node:assert/strict';
import test from 'node:test';
import { makeScopeDecisionFixture } from './cli-scope-decision.test.fixture.js';

test('scope review decisions record approved over-budget scope and reject unexpected scope flags on in-budget tasks', async (t) => {
  const { run, task, itemAt, commitChange, addTask, keyFor, reviews } = makeScopeDecisionFixture(t);

  await addTask('task-1', 'Change value again', 'value changes again');
  commitChange(0, 4, 'another change');
  const nextFirstGate = await task('run-checks', 'task-1', '--max-diff-lines', '1', '--json');
  const nextKey = keyFor(0);
  assert.match(String(nextFirstGate.kickoff), new RegExp(`--scope-target ${nextKey}`));
  const approved = await run(['task', 'record-review', 'task-1', '--pass-with-notes', '--by', 'reader', '--evidence', 'Observed passing assertion',
    '--scope-target', nextKey, '--scope-decision', 'approve', '--scope-reason', 'Only one testable change', '--json']);
  assert.equal(approved.code, 0, `${approved.stdout}\n${approved.stderr}`);
  const decision = (itemAt(0).history as Array<{ scopeDecision?: { decision: string; reason: string; verifierId: string; target: { taskId: string } } }>).at(-1)?.scopeDecision;
  assert.equal(decision?.verifierId, 'reader');
  assert.equal(decision?.decision, 'approve');
  assert.equal(decision?.reason, 'Only one testable change');
  assert.equal(decision?.target.taskId, 'task-1');

  await addTask('task-2', 'Small change', 'value changes slightly');
  commitChange(1, 3, 'small change');
  await task('run-checks', 'task-2', '--max-diff-lines', '100', '--json');
  const beforeLegacyReview = await reviews();
  const extraScope = await run(['task', 'record-review', 'task-2', '--pass', '--by', 'reader', '--evidence', 'Observed passing assertion',
    '--scope-target', '0'.repeat(64), '--scope-decision', 'approve', '--scope-reason', 'One coherent change', '--json']);
  assert.equal(extraScope.code, 1);
  assert.equal(itemAt(1).stage, 'checks-passed');
  assert.equal(await reviews(), beforeLegacyReview);
  const legacyReview = await run(['task', 'record-review', 'task-2', '--pass', '--by', 'reader', '--evidence', 'Observed passing assertion', '--json']);
  assert.equal(legacyReview.code, 0, `${legacyReview.stdout}\n${legacyReview.stderr}`);
});
