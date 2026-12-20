import assert from 'node:assert/strict';
import test from 'node:test';
import { caller, lib, reviewedTask } from './cli-landing-base.test.fixture.js';

test('a fixed review base mismatch explains the checked and landing bases in JSON (followUp=false, action=check-merge)', async (t) => {
  const followUp = false;
  const task = await reviewedTask(t, false, true);
  const landingBaseSha = task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  task.update('merge');
  if (followUp) task.commit({ 'lib.mjs': lib(2, 'export const VALUE_SCALE = 1;\n') }, 'adapt after combined check');
  await task.rereview();

  const jsonResult = await task.run('task', 'check-merge', 'task-1', '--trunk', 'origin/main', '--json');
  const report = JSON.parse(jsonResult.stdout) as {
    impact: { action: string };
    item: { gate: { baseSha: string }; binding: { baseRef: string } };
    baseMismatch: { kind: string; checkedBaseSha: string; landingBaseSha: string; recovery: string };
  };
  assert.equal(jsonResult.code, 1, jsonResult.stdout);
  assert.equal(report.impact.action, 'blocked-no-verdict');
  assert.equal(report.item.gate.baseSha, task.b0);
  assert.equal(report.item.binding.baseRef, task.b0);
  assert.deepEqual(report.baseMismatch, {
    kind: 'pinned-base-mismatch',
    checkedBaseSha: task.b0,
    landingBaseSha,
    recovery: report.baseMismatch.recovery,
  });
  assert.ok(report.baseMismatch.recovery.length > 20);
});
