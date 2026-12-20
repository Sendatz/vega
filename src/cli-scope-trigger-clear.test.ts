import assert from 'node:assert/strict';
import test from 'node:test';
import { makeCheckedTask } from './cli-scope-trigger.test.fixture.js';

test('a later in-budget gate clears the persisted advisory and next kickoff', async (t) => {
  const { runChecks, runNext, readItem, readGateArtifact } = await makeCheckedTask(t);

  await runChecks('--max-diff-lines', '5', '--json');
  const output = JSON.parse(await runChecks('--max-diff-lines', '7', '--json'));
  const item = readItem();
  const artifact = readGateArtifact();
  assert.equal(Object.hasOwn(output, 'scopeReview'), false);
  assert.equal(Object.hasOwn(item.gate, 'scopeReview'), false);
  assert.equal(Object.hasOwn(artifact.proof, 'scopeReview'), false);
  assert.equal(output.kickoff.includes('Scope review advisory'), false);
  const next = JSON.parse(await runNext('--json'));
  const action = next.find((entry: { id: string }) => entry.id === 'task-1');
  assert.equal(action.kickoff.includes('Scope review advisory'), false);
});
