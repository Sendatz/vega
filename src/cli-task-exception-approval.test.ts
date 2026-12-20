import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ROOT_KEY, seed } from './cli-task-exception-approval.test.fixture.js';
import { exceptionTargetId } from './core/task-exception-target.js';
import { exceptionSummary } from './core/task-exception-text.js';

test('records one approval, stays in progress and asks for a recheck', async (t) => {
  const s = await seed(t);
  await s.fail(s.target);
  const before = await s.stored();

  const first = await s.approve();
  assert.equal(first.code, 0, first.stderr);
  const after = await s.stored();
  const receipt = after.history.at(-1)?.exception;
  assert.ok(receipt);
  assert.equal(after.stage, 'in-progress');
  assert.deepEqual(after.history.slice(0, -1), before.history);
  assert.deepEqual({ ...after, history: before.history, updatedAt: before.updatedAt }, before);
  assert.ok(first.stdout.includes(exceptionSummary(receipt)), first.stdout);
  assert.match(first.stdout, /Recheck required\. The check has not passed\./);
  assert.match(first.stdout, /next: svega task run-checks task-1/);
  assert.equal(first.stdout.includes(ROOT_KEY), false);

  const bytes = readFileSync(s.storePath, 'utf8');
  const again = await s.approve([...s.flags(), '--json']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(readFileSync(s.storePath, 'utf8'), bytes);
  assert.deepEqual(JSON.parse(again.stdout), {
    id: 'task-1', stage: 'in-progress', recheckRequired: true, targetId: exceptionTargetId(s.target),
    exception: exceptionSummary(receipt), next: 'svega task run-checks task-1',
  });
  assert.equal(again.stdout.includes(ROOT_KEY), false);

  await s.refuses('different approval', /different active exception/, s.flags({ by: 'root-s' }));
});
