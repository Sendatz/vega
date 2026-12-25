import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { reviewedTask } from './cli-landing-carry.test.fixture.js';
import { candidateVerdict, landingVerdict } from './core/candidate-verdict.js';
import { defaultVerdictLedgerPath, loadSharedVerdictLedgerReadOnly } from './core/verdict-ledger.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';

test('a review interrupted before its task record authorizes no pull request until it is recorded again', async (t) => {
  const task = await reviewedTask(t, false, true);
  const storePath = defaultWorkStorePath(task.stateDir);
  const ledgerPath = defaultVerdictLedgerPath({ evidenceDir: task.stateDir });
  const headBranch = task.git('symbolic-ref', '--short', 'HEAD');
  const reviewedHead = task.git('rev-parse', 'HEAD');
  const completed = readFileSync(storePath, 'utf8');
  const store = await loadWorkStore(storePath);
  const [approved] = store.items;
  assert.ok(approved?.stage === 'review-passed', approved?.stage);
  const { verdict, ...pending } = approved;
  const interrupted = JSON.stringify({
    ...store, items: [{ ...pending, stage: 'checks-passed', history: approved.history.slice(0, -1) }],
  });
  task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
  task.update('rebase');
  const movedHead = task.git('rev-parse', 'HEAD');

  const observe = async (headSha: string, code: number, reason: RegExp) => {
    task.repoGit('checkout', '--detach', headSha);
    const result = await task.run('pr', 'check-review', '--pr', '42');
    assert.equal(result.code, code, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, reason);
    const [{ records }, { items }] = await Promise.all([
      loadSharedVerdictLedgerReadOnly(ledgerPath, []), loadWorkStore(storePath),
    ]);
    const target = { prNumber: 42, headBranch, headSha, patchId: verdict.patchId };
    const selected = [candidateVerdict(records, items, 42, headSha), landingVerdict(records, items, target)];
    const expected = code === 0 ? '42' : undefined;
    assert.deepEqual(selected.map((record) => record?.prRef), [expected, expected]);
  };

  writeFileSync(storePath, interrupted);
  for (const head of [movedHead, reviewedHead]) await observe(head, 1, /task never saved this review/);
  writeFileSync(storePath, completed);
  await observe(movedHead, 0, /carried by matching stable patch ID/);
  await observe(reviewedHead, 0, /matches the current head/);

  writeFileSync(storePath, interrupted);
  task.git('reset', '--hard', reviewedHead);
  await task.succeed('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'verified value() returns 2');
  await observe(reviewedHead, 0, /matches the current head/);
  const approvalId = (await loadWorkStore(storePath)).items[0]?.history.at(-1)?.approvalId;
  assert.ok(approvalId);
  assert.notEqual(approvalId, approved.history.at(-1)?.approvalId);
});
