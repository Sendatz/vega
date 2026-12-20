import assert from 'node:assert/strict';
import test from 'node:test';
import { prepare } from './cli-test-gate-ref.test.fixture.js';

test('task run-checks still rejects a tracked working tree edit during the gate', async (t) => {
  const { fixture, item } = await prepare(t, 'tracked edit');
  const result = await fixture.run(['task', 'run-checks', 'task-1', '--json']);
  assert.notEqual(result.code, 0);
  assert.match(result.stdout, /worktree changed during the gate/);
  assert.equal(item().stage, 'in-progress');
  assert.equal(item().activeRun, undefined);
});
