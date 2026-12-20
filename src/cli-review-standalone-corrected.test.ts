import assert from 'node:assert/strict';
import test from 'node:test';
import { standaloneFixture } from './cli-review-standalone.test.fixture.js';
import { loadVerdictLedger } from './core/verdict-ledger.js';

test('a corrected commit after standalone PR rejections restores landing and retains rejection history', async (t) => {
  const fx = await standaloneFixture(t);

  fx.commit('rejected-a');
  assert.equal((await fx.review('#42', 'fail')).code, 0);
  fx.commit('rejected-b');
  assert.equal((await fx.review('42', 'fail')).code, 0);
  fx.link(42);

  const corrected = fx.commit('corrected-c');
  await fx.approveTask();
  const passed = await fx.review('#42', 'pass');
  assert.equal(passed.code, 0, passed.stderr);
  assert.deepEqual(fx.newGhCalls(), []);
  const landable = await fx.succeed('work', 'check-merge', 'task-1', '--trunk', 'main');
  assert.match(landable.stdout, /^Trunk impact: merge$/m);
  fx.assertMergeReads('42', corrected.headSha);
  const stored = (await loadVerdictLedger(fx.ledgerPath)).find(({ prRef }) => prRef === '#42');
  assert.equal(stored?.headSha, corrected.headSha);
  assert.equal(stored?.rejectionHistory?.length, 2);
  assert.deepEqual(fx.newGhCalls(), []);
});
