import assert from 'node:assert/strict';
import test from 'node:test';
import { scenario } from './cli-task-exception-lifecycle.test.fixture.js';

test('leaves unsigned checks and reviews unchanged', async (t) => {
  const s = await scenario(t);
  await s.start('task-1', 'export const read = (x: number): number => x;\n');
  const checked = await s.task(['run-checks', 'task-1'], s.fx.env);
  assert.equal(checked.code, 0, checked.stderr + checked.stdout);
  assert.match(checked.stdout, /· Checks passed \(/u);
  assert.doesNotMatch(checked.stdout, /with an exception|Exception target|policy:exception/u);
  const reviewed = await s.review('--pass', 'reviewer-third', s.fx.env);
  assert.equal(reviewed.code, 0, reviewed.stderr);
  const [record] = await s.ledger();
  assert.ok(record);
  assert.equal(Object.hasOwn(record, 'exception'), false);
});
