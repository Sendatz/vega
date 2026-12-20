import assert from 'node:assert/strict';
import test from 'node:test';
import { makeCheckedTask } from './cli-scope-trigger.test.fixture.js';

test('task next holds review when persisted scope evidence no longer matches its gate', async (t) => {
  const { runChecks, runNext, mismatchStoredScopeRecord } = await makeCheckedTask(t);

  await runChecks('--max-diff-lines', '5', '--json');
  mismatchStoredScopeRecord();
  const actions = JSON.parse(await runNext('--json'));
  const action = actions.find((entry: { id: string }) => entry.id === 'task-1');
  assert.equal(action.actor, 'none');
  assert.match(action.action, /hold independent review: persisted scope review evidence is inconsistent or unreadable/);
  assert.equal(Object.hasOwn(action, 'command'), false);
  assert.equal(Object.hasOwn(action, 'kickoff'), false);
});
