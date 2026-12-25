import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { reviewedTask } from './cli-landing-carry.test.fixture.js';
import { defaultVerdictLedgerPath, loadSharedVerdictLedgerReadOnly } from './core/verdict-ledger.js';
import {
  claimActiveRun, createWork, defaultWorkStorePath, loadWorkStore, updateWorkStore, workArtifactsDir,
} from './core/work.js';

test('explicit checks replace a carried approval and require a fresh independent review', async (t) => {
  const task = await reviewedTask(t);
  const storePath = defaultWorkStorePath(task.stateDir);
  const ledgerPath = defaultVerdictLedgerPath({ evidenceDir: task.stateDir });
  const artifacts = workArtifactsDir(task.stateDir, 'task-1');
  const outcome = (name: string): unknown => JSON.parse(readFileSync(join(artifacts, name), 'utf8'));
  const archives = () => readdirSync(artifacts).filter((name) => /^gate-.+\.json$/.test(name));
  const stored = async () => (await loadWorkStore(storePath)).items.find(({ id }) => id === 'task-1');
  const retired = async () => (await loadSharedVerdictLedgerReadOnly(ledgerPath, [])).records.map((record) => record.retired);
  const reviews = async () => Object.fromEntries((await loadSharedVerdictLedgerReadOnly(ledgerPath, [])).records.map((record) => [
    record.prRef,
    {
      headSha: record.headSha, ownerId: record.ownerId, verifierId: record.verifierId,
      decision: record.decision, retired: record.retired,
    },
  ]));

  const approved = await stored();
  assert.ok(approved?.stage === 'review-passed', approved?.stage);
  const original = outcome('gate.json');
  const sameHead = await task.run('task', 'run-checks', 'task-1');
  assert.equal(sameHead.code, 1);
  assert.match(`${sameHead.stdout}\n${sameHead.stderr}`, /in stage review-passed\. Run svega task check-merge task-1/);

  const trunk = task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
  task.update('merge');
  const head = task.git('rev-parse', 'HEAD');
  const now = new Date().toISOString();
  const sibling = claimActiveRun(createWork({
    title: 'Hold capacity', kind: 'change', ownerId: 'other', binding: { ...approved.binding, branch: 'svega/task-2' },
  }, 'task-2', now), 'gate', process.pid, 'capacity-holder', now);
  await updateWorkStore(storePath, (store) => ({ store: { ...store, items: [...store.items, sibling] }, result: undefined }));
  const blocked = await task.run('task', 'run-checks', 'task-1');
  assert.equal(blocked.code, 1);
  assert.match(blocked.stdout, /Full check capacity is in use by task-2/);
  assert.deepEqual(await stored(), approved);
  assert.deepEqual(archives(), []);
  assert.deepEqual(await retired(), [undefined]);
  await updateWorkStore(storePath, (store) => ({
    store: { ...store, items: store.items.filter(({ id }) => id !== 'task-2') }, result: undefined,
  }));

  await task.succeed('task', 'run-checks', 'task-1');
  const refreshed = await stored();
  assert.ok(refreshed?.stage === 'checks-passed', refreshed?.stage);
  assert.equal(refreshed.gate.headSha, head);
  assert.equal(refreshed.gate.baseSha, trunk);
  assert.equal(refreshed.rebases, 1);
  assert.equal(refreshed.activeRun, undefined);
  assert.equal('verdict' in refreshed, false);
  assert.deepEqual(refreshed.history.slice(0, approved.history.length), approved.history);
  assert.deepEqual(refreshed.history.slice(approved.history.length).map(({ from, to, cause }) => [from, to, cause]), [
    ['review-passed', 'in-progress', 'gate'],
    ['in-progress', 'checks-passed', 'gate'],
  ]);
  assert.deepEqual(archives().map(outcome), [original]);
  assert.partialDeepStrictEqual(outcome('gate.json'), { passed: true, proof: { headSha: head } });
  assert.deepEqual(await retired(), [true]);

  const unreviewed = await task.checkMerge();
  assert.equal(unreviewed.code, 1);
  assert.match(`${unreviewed.stdout}\n${unreviewed.stderr}`, /in stage checks-passed/);
  await task.succeed('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer2', '--evidence', 'verified refreshed head');
  assert.notEqual(head, approved.gate.headSha);
  assert.deepEqual(await reviews(), {
    'work:task-1': {
      headSha: approved.gate.headSha, ownerId: 'implementer', verifierId: 'reviewer', decision: 'pass', retired: true,
    },
    '42': { headSha: head, ownerId: 'implementer', verifierId: 'reviewer2', decision: 'pass', retired: undefined },
  });
  const rereviewed = await stored();
  assert.ok(rereviewed?.stage === 'review-passed', rereviewed?.stage);
  assert.equal(rereviewed.pr, 42);
  assert.partialDeepStrictEqual(rereviewed.verdict, { prRef: '42', headSha: head });
  const reviewed = await task.checkMerge();
  assert.equal(reviewed.code, 0, `${reviewed.stdout}\n${reviewed.stderr}`);
  assert.match(reviewed.stdout, /^Trunk impact: merge$/m);
  assert.doesNotMatch(reviewed.stdout, /Verdict carried by stable patch ID/);
});
