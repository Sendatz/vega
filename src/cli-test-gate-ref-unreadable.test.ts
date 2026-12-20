import assert from 'node:assert/strict';
import test from 'node:test';
import { prepare } from './cli-test-gate-ref.test.fixture.js';

test('task run-checks rejects unreadable checkout during the gate', async (t) => {
  const { fixture, item } = await prepare(t, 'unreadable checkout');
  const result = await fixture.run(['task', 'run-checks', 'task-1', '--json']);
  assert.notEqual(result.code, 0, `${result.stdout}\n${result.stderr}`);
  const current = item();
  assert.ok(current);
  assert.equal(current.stage, 'in-progress');
  assert.equal(current.gate, undefined);
  assert.equal(current.activeRun, undefined);
});

test('task run-checks passes for an unchanged bound checkout', async (t) => {
  const { fixture, item } = await prepare(t, 'none');
  const head = fixture.git(item().binding.worktreeRoot, 'rev-parse', 'HEAD');
  const result = await fixture.run(['task', 'run-checks', 'task-1', '--json']);
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(item().stage, 'checks-passed');
  assert.equal(item().gate?.headSha, head);
});
