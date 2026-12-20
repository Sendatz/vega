import assert from 'node:assert/strict';
import test from 'node:test';
import { PASSED_WITH_EXCEPTION, ROOT_KEY, scenario } from './cli-task-exception-lifecycle.test.fixture.js';
import { exceptionSummary } from './core/task-exception-text.js';

test('carries one approval through the recheck and refuses review by its signer', async (t) => {
  const s = await scenario(t);
  await s.start('task-1');

  const text = await s.task(['run-checks', 'task-1']);
  assert.equal(text.code, 1, text.stderr + text.stdout);
  const targetId = await s.failCheck();
  assert.ok(text.stdout.includes(`Exception target ${targetId}.`), text.stdout);
  assert.match(text.stdout, /read\.ts:1:\d+ violates ts\/no-non-null-assertion\. Prefer fixing/u);
  assert.match(text.stdout, /next: fix /u);

  const approved = await s.approve('task-1', targetId);
  assert.equal(approved.code, 0, approved.stderr);
  assert.equal((await s.stored()).stage, 'in-progress');
  const early = await s.review('--pass', 'reviewer-third');
  assert.equal(early.code, 1, early.stdout);
  assert.match(early.stderr, /run-checks task-1/u);

  const checked = await s.task(['run-checks', 'task-1']);
  assert.equal(checked.code, 0, checked.stderr + checked.stdout);
  assert.match(checked.stdout, PASSED_WITH_EXCEPTION);
  assert.match(checked.stdout, /never pass on the approval alone/u);
  assert.match(checked.stdout, /signer cannot review/u);
  assert.equal(checked.stdout.includes(ROOT_KEY), false);
  const item = await s.stored();
  assert.ok(item.stage === 'checks-passed' && item.gate.exception);
  const receipt = item.gate.exception;
  assert.ok(checked.stdout.includes(exceptionSummary(receipt)), checked.stdout);

  const signer = await s.review('--pass', 'reviewer-root');
  assert.equal(signer.code, 1, signer.stdout);
  assert.match(signer.stderr, /other than its signer/u);
});
