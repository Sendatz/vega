import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { reviewedTask } from './cli-landing-carry.test.fixture.js';
import { landingVerdict } from './core/candidate-verdict.js';
import {
  defaultVerdictLedgerPath, loadSharedVerdictLedgerReadOnly, loadVerdictLedger, saveVerdictLedger,
} from './core/verdict-ledger.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';

test('failed checks keep linked PR approvals withdrawn after the branch returns to the reviewed head', async (t) => {
  const task = await reviewedTask(t, false, true);
  const storePath = defaultWorkStorePath(task.stateDir);
  const ledgerPath = defaultVerdictLedgerPath({ evidenceDir: task.stateDir });
  const headBranch = task.git('symbolic-ref', '--short', 'HEAD');
  const reviewedHead = task.git('rev-parse', 'HEAD');
  task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
  task.update('rebase');
  const head = task.git('rev-parse', 'HEAD');
  const [original] = await loadVerdictLedger(ledgerPath);
  assert.ok(original);
  const { patchId, recordedAt } = original;
  assert.equal(original.prRef, '42');
  await saveVerdictLedger(ledgerPath, [original, { ...original, prRef: '#42', headSha: head }]);
  const ledger = readFileSync(ledgerPath, 'utf8');

  const checkReview = async (headSha: string, code: number, reason: RegExp) => {
    task.repoGit('checkout', '--detach', headSha);
    const result = await task.run('pr', 'check-review', '--pr', '42');
    assert.equal(result.code, code, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, reason);
  };
  const guardReview = async (headSha: string) => {
    const [{ records }, { items }] = await Promise.all([
      loadSharedVerdictLedgerReadOnly(ledgerPath, []), loadWorkStore(storePath),
    ]);
    return landingVerdict(records, items, { prNumber: 42, headBranch, headSha, patchId })?.prRef;
  };
  await checkReview(head, 0, /carried by matching stable patch ID/);
  assert.equal(await guardReview(head), '#42');
  assert.equal(await guardReview(reviewedHead), '42');

  const failed = await task.run('task', 'run-checks', 'task-1', '--max-diff-lines', '1', '--hard-max-diff-lines', '1');
  assert.equal(failed.code, 1, `${failed.stdout}\n${failed.stderr}`);
  const after = (await loadWorkStore(storePath)).items[0];
  assert.ok(after?.stage === 'in-progress', after?.stage);
  assert.deepEqual(after.lastGate?.failing, ['scope-budget']);
  assert.equal(after.pr, 42);
  assert.deepEqual(after.history.flatMap(({ retiredReviews }) => retiredReviews ?? []), [
    { prRef: '42', headSha: reviewedHead, recordedAt },
    { prRef: '#42', headSha: head, recordedAt },
  ]);
  assert.equal(readFileSync(ledgerPath, 'utf8'), ledger);

  task.git('reset', '--hard', reviewedHead);
  await checkReview(reviewedHead, 1, /later check run retired this review/);
  for (const headSha of [head, reviewedHead]) assert.equal(await guardReview(headSha), undefined);
  const unchecked = await task.run('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer2', '--evidence', 'old head');
  assert.equal(unchecked.code, 1);
  assert.match(`${unchecked.stdout}\n${unchecked.stderr}`, /in stage in-progress\. Run svega task run-checks task-1 first/);
  const withheld = await task.checkMerge();
  assert.equal(withheld.code, 1);
  assert.match(`${withheld.stdout}\n${withheld.stderr}`, /in stage in-progress/);
});
