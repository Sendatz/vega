import assert from 'node:assert/strict';
import test from 'node:test';
import { makeCheckedTask } from './cli-scope-trigger.test.fixture.js';

test('task next holds review when the pinned diff count changes after a rename reobservation', async (t) => {
  const { runChecks, runNext, readItem, configurePinnedTwoLineRenameDiff, addOtherTask, disableRenameDetection } = await makeCheckedTask(t);
  configurePinnedTwoLineRenameDiff();

  await runChecks('--max-diff-lines', '1', '--json');
  const item = readItem();
  assert.equal(item.gate.scopeReview.changedLineCount, 2);
  await addOtherTask();

  const matching = JSON.parse(await runNext('--json'));
  const matchingAction = matching.find((entry: { id: string }) => entry.id === 'task-1');
  assert.equal(matchingAction.actor, 'verifier');
  assert.ok(matchingAction.kickoff.includes('Scope review advisory (diff exceeded 1 lines):'));
  const otherMatchingAction = matching.find((entry: { id: string }) => entry.id === 'task-2');
  assert.equal(otherMatchingAction.actor, 'owner');
  assert.ok(otherMatchingAction.kickoff);

  disableRenameDetection();
  const changed = JSON.parse(await runNext('--json'));
  const changedAction = changed.find((entry: { id: string }) => entry.id === 'task-1');
  assert.equal(changedAction.actor, 'none');
  assert.match(changedAction.action, /hold independent review: persisted scope review evidence is inconsistent or unreadable/);
  assert.equal(Object.hasOwn(changedAction, 'command'), false);
  assert.equal(Object.hasOwn(changedAction, 'kickoff'), false);
  const otherChangedAction = changed.find((entry: { id: string }) => entry.id === 'task-2');
  assert.equal(otherChangedAction.actor, 'owner');
  assert.ok(otherChangedAction.kickoff);
});
