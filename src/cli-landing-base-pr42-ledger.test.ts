import assert from 'node:assert/strict';
import test from 'node:test';
import { caller, lib, reviewedTask } from './cli-landing-base.test.fixture.js';

test('re-reviewing after check-merge observed PR 42 records prRef 42 with trunk merge base in pr list-reviews', async (t) => {
  const task = await reviewedTask(t);
  const t1 = task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  const before = await task.checkMerge();
  assert.equal(before.code, 1, `${before.stdout}${before.stderr}`);
  task.update('merge');
  const head = task.commit({ 'lib.mjs': lib(2, 'export const VALUE_SCALE = 1;\n') }, 'adapt after testing the combined tree');
  await task.rereview();
  const listed = await task.succeed('pr', 'list-reviews', '--json');
  const records = JSON.parse(listed.stdout) as Array<Record<string, unknown>>;
  const record = records.filter((entry) => entry.prRef === '42').at(-1);
  assert.ok(record, listed.stdout);
  assert.equal(record.baseSha, t1);
  assert.equal(record.headSha, head);
});
