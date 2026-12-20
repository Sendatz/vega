import assert from 'node:assert/strict';
import test from 'node:test';
import { caller, lib, reviewedTask } from './cli-landing-base.test.fixture.js';

test('a fixed review base mismatch explains the checked and landing bases in text (followUp=false, action=check-merge)', async (t) => {
  const followUp = false;
  const task = await reviewedTask(t, false, true);
  const landingBaseSha = task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  task.update('merge');
  if (followUp) task.commit({ 'lib.mjs': lib(2, 'export const VALUE_SCALE = 1;\n') }, 'adapt after combined check');
  await task.rereview();

  const textResult = await task.run('task', 'check-merge', 'task-1', '--trunk', 'origin/main');
  assert.equal(textResult.code, 1, textResult.stdout);
  assert.ok(textResult.stdout.includes(task.b0));
  assert.ok(textResult.stdout.includes(landingBaseSha));
});
