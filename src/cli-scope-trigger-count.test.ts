import assert from 'node:assert/strict';
import test from 'node:test';
import { makeCheckedTask } from './cli-scope-trigger.test.fixture.js';

test('task next holds review when the persisted scope count is changed from the pinned diff count', async (t) => {
  const { runChecks, runNext, readItem, configurePinnedTwoLineRenameDiff, addOtherTask, mismatchStoredScopeCount } = await makeCheckedTask(t);
  configurePinnedTwoLineRenameDiff();

  await runChecks('--max-diff-lines', '1', '--json');
  const item = readItem();
  assert.equal(item.gate.scopeReview.changedLineCount, 2);
  await addOtherTask();

  const matching = JSON.parse(await runNext('--json'));
  const matchingAction = matching.find((entry: { id: string }) => entry.id === 'task-1');
  assert.equal(matchingAction.actor, 'verifier');
  assert.ok(matchingAction.kickoff.includes('Scope review advisory (diff exceeded 1 lines):'));

  mismatchStoredScopeCount();
  const changed = JSON.parse(await runNext('--json'));
  const changedAction = changed.find((entry: { id: string }) => entry.id === 'task-1');
  assert.equal(changedAction.actor, 'none');
  assert.match(changedAction.action, /hold independent review: persisted scope review evidence is inconsistent or unreadable/);
  assert.equal(Object.hasOwn(changedAction, 'command'), false);
  assert.equal(Object.hasOwn(changedAction, 'kickoff'), false);
  const otherAction = changed.find((entry: { id: string }) => entry.id === 'task-2');
  assert.equal(otherAction.actor, 'owner');
  assert.ok(otherAction.kickoff);
});
