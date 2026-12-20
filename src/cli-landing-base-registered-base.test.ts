import assert from 'node:assert/strict';
import test from 'node:test';
import { caller, lib, reviewedTask } from './cli-landing-base.test.fixture.js';

test('a branch that did not take the newer trunk keeps the registered base', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  task.commit({ 'lib.mjs': lib(2, 'export const VALUE_SCALE = 1;\n') }, 'follow-up without updating');
  const checks = await task.succeed('task', 'run-checks', 'task-1');
  assert.match(checks.stdout, new RegExp(`Base: ${task.b0}`));
});
