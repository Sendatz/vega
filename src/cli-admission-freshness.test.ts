import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { reviewed } from './cli-admission.test.fixture.js';
import { recordAutomationHold } from './core/automation-hold.js';
import { loadVerdictLedger, recordVerdict } from './core/verdict-ledger.js';
import { loadWorkStore } from './core/work.js';

const pr = ['pr', 'merge', '--pr', '#42', '--risk-auto'];
const land = ['land', 'merge', '--pr', '42', '--mode', 'full', '--merge-queue'];
const task = ['task', 'check-merge', 'task-1', '--risk-auto'];
const work = ['work', 'land', 'task-1', '--merge', '--auto-merge'];

test('landing rechecks receipt and work state after required CI and honors feature and release holds', async (t) => {
  const s = await reviewed(t);
  const receipt = await s.issue();
  const valid = readFileSync(receipt);
  const direct = ['task', 'merge', 'task-1', '--risk-auto'];
  const queued = ['pr', 'check-merge', '--pr', '#42', '--auto-merge'];
  for (const featureId of ['*', '@release', 'app', 'other']) {
    await recordAutomationHold(s.holdDir, { featureId, revision: s.head, reason: 'ci', policyDigest: 'a'.repeat(64) });
    if (featureId === 'other') break;
    await s.refused(queued);
    await s.refused(direct);
    rmSync(s.holdDir, { recursive: true });
  }
  assert.equal((await s.run(queued)).code, 0);
  assert.match((await s.refused(pr, { ADMISSION_CI: 'FAILURE' })).result?.reason ?? '', /Required CI/u);
  assert.match((await s.refused(work, { ADMISSION_CI: 'missing' })).result?.reason ?? '', /Required CI/u);
  await s.refused(land, { ADMISSION_MUTATE: receipt });
  assert.equal(readFileSync(receipt, 'utf8'), '{}');
  writeFileSync(receipt, valid);
  const store = readFileSync(s.store);
  await s.refused(direct, { ADMISSION_MUTATE: s.store });
  assert.equal(readFileSync(s.store, 'utf8'), '{}');
  writeFileSync(s.store, store);
  const ledger = readFileSync(s.ledger);
  await s.refused(pr, { ADMISSION_MUTATE: s.ledger });
  assert.equal(readFileSync(s.ledger, 'utf8'), '{}');
  writeFileSync(s.ledger, ledger);
  await s.landed(direct, false);
});

test('a direct or second linked rejection overrides task approval on both entry points', async (t) => {
  const s = await reviewed(t);
  await s.issue();
  const [approval] = await loadVerdictLedger(s.ledger);
  assert.ok(approval);
  assert.equal(approval.prRef, 'work:task-1');
  const { signature: _signature, ...input } = approval;
  const auth = { verifierSigningKey: 'synthetic-landing-key', authorizedVerifiers: ['reviewer'] };
  await recordVerdict(s.ledger, { ...input, prRef: '#42' }, auth);
  const current = await loadWorkStore(s.store);
  const [first] = current.items;
  assert.ok(first?.stage === 'review-passed');
  const other = { ...first, id: 'task-2', verdict: { ...first.verdict, prRef: 'work:task-2' } };
  writeFileSync(s.store, JSON.stringify({ ...current, nextSeq: 3, items: [first, other] }));
  const preview = ['pr', 'check-merge', '--pr', '42', '--risk-auto'];
  assert.equal((await s.run(preview)).code, 0);
  assert.equal((await s.run(task)).code, 0);
  await recordVerdict(s.ledger, { ...input, prRef: 'work:task-2', decision: 'fail' }, auth);
  await s.refused(preview);
  await s.refused(task);
  writeFileSync(s.store, JSON.stringify(current));
  await recordVerdict(s.ledger, { ...input, prRef: '#42', decision: 'fail' }, auth);
  await s.refused(pr);
  await s.refused(work);
});
