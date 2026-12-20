import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { seed } from './cli-task-exception-approval.test.fixture.js';

test('keeps a plan-next value or operand on an approval out of plan-next', async (t) => {
  const s = await seed(t);
  await s.fail(s.target);
  await s.refuses('plan-next finding', /does not match/, s.flags({ finding: 'plan-next' }));
  await s.refuses('plan-next operand', /exactly one task ID/, ['plan-next', ...s.flags()]);
  const before = readFileSync(s.storePath, 'utf8');
  const leading = await s.fx.run(['task', '--reason', 'plan-next', 'approve-exception', 'task-1'], { env: s.env });
  assert.equal(leading.code, 1, leading.stdout);
  assert.match(leading.stderr, /Provide --finding exactly once/);
  assert.equal(readFileSync(s.storePath, 'utf8'), before);
});
