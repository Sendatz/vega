import assert from 'node:assert/strict';
import test from 'node:test';
import { scenario } from './cli-task-exception-lifecycle.test.fixture.js';

test('enforces policy and root authorization before recording an independent exception review', async (t) => {
  const s = await scenario(t);
  await s.start('task-1');

  const targetId = await s.failCheck();
  assert.equal((await s.approve('task-1', targetId)).code, 0);
  assert.equal((await s.task(['run-checks', 'task-1'])).code, 0);
  const item = await s.stored();
  assert.ok(item.stage === 'checks-passed' && item.gate.exception);
  const receipt = item.gate.exception;

  const config = await s.fx.run(['config', 'set', 'policy-preset', 'off'], { env: s.env });
  assert.equal(config.code, 0, config.stderr);
  const stale = await s.review('--pass', 'reviewer-third');
  assert.equal(stale.code, 1, stale.stdout);
  assert.match(stale.stderr, /policy changed/u);
  const restored = await s.fx.run(['config', 'set', 'policy-preset', 'standard'], { env: s.env });
  assert.equal(restored.code, 0, restored.stderr);

  const unrooted = await s.review('--pass', 'reviewer-third', s.fx.env);
  assert.equal(unrooted.code, 1, unrooted.stdout);
  assert.match(unrooted.stderr, /Root authorization/u);
  assert.deepEqual(await s.ledger(), []);

  const reviewed = await s.review('--pass', 'reviewer-third', s.env, ['--json']);
  assert.equal(reviewed.code, 0, reviewed.stderr);
  const [record] = await s.ledger();
  assert.deepEqual(record?.exception, receipt);
  assert.equal(record?.gateSummary, item.gate.summary);
  const passed = await s.stored();
  assert.ok(passed.stage === 'review-passed');
  assert.deepEqual(passed.gate.exception, receipt);
});
