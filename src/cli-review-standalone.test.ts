import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { REJECTED, standaloneFixture } from './cli-review-standalone.test.fixture.js';
import { loadVerdictLedger } from './core/verdict-ledger.js';

test('a standalone PR rejection survives a later rejection, a return, and leaves an unrelated PR mergeable', async (t) => {
  const fx = await standaloneFixture(t);

  const rejectedA = fx.commit('rejected-a');
  const failedA = await fx.review('#42', 'fail');
  assert.equal(failedA.code, 0, failedA.stderr);
  const rejectedB = fx.commit('rejected-b');
  const failedB = await fx.review('42', 'fail');
  assert.equal(failedB.code, 0, failedB.stderr);

  const returned = fx.commit('rejected-a');
  assert.equal(returned.treeSha, rejectedA.treeSha);
  assert.notEqual(returned.headSha, rejectedA.headSha);

  const records = await loadVerdictLedger(fx.ledgerPath);
  assert.equal(records.length, 1);
  assert.deepEqual(
    records[0]?.rejectionHistory?.map(({ headSha, treeSha }) => ({ headSha, treeSha })),
    [rejectedA, rejectedB],
  );

  const ledgerBefore = readFileSync(fx.ledgerPath);
  for (const prRef of ['42', '#42']) {
    const refused = await fx.review(prRef, 'pass');
    assert.notEqual(refused.code, 0, refused.stdout);
    assert.match(refused.stderr, REJECTED);
  }
  assert.deepEqual(readFileSync(fx.ledgerPath), ledgerBefore);

  await fx.approveTask();
  assert.deepEqual(fx.newGhCalls(), []);

  fx.link(43);
  const unrelated = await fx.succeed('work', 'check-merge', 'task-1', '--trunk', 'main');
  assert.match(unrelated.stdout, /^Trunk impact: merge$/m);
  fx.assertMergeReads('43', returned.headSha);
});
