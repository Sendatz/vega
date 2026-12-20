import assert from 'node:assert/strict';
import test from 'node:test';
import { caller, lib, reviewedTask } from './cli-landing-base.test.fixture.js';

test('incorporating newer trunk and adapting marks task status In progress (Patch changed)', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  const before = await task.checkMerge();
  assert.equal(before.code, 1, `${before.stdout}${before.stderr}`);
  assert.match(before.stdout, /^Trunk impact: check-merge-result$/m);
  task.update('merge');
  task.commit({ 'lib.mjs': lib(2, 'export const VALUE_SCALE = 1;\n') }, 'adapt after testing the combined tree');
  const status = await task.succeed('task', 'status');
  assert.match(status.stdout, /In progress \(Patch changed/);
});
