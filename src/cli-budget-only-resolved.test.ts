import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewedBudgetOnlyRepo } from './cli-budget-only-sampling.test.fixture.js';
import { recordAutomationHold, resolveAutomationHold } from './core/automation-hold.js';

test('a budget-only proof issued after both holds are resolved is valid but still refused', async (t) => {
  const { trunk, gh, holdDir, run, refuse } = await reviewedBudgetOnlyRepo(t);
  for (const featureId of ['*', '@release']) {
    const { id } = await recordAutomationHold(holdDir, { featureId, revision: trunk, reason: 'ci', policyDigest: 'a'.repeat(64) });
    await resolveAutomationHold(holdDir, id, 'operator', 'synthetic recovery');
  }

  assert.equal((await run('0', 'pr', 'verify-features', '--pr', '42', '--by', 'reviewer')).code, 0);
  const { code: enforced, report: recovered } = await run('0', 'pr', 'check-features', '--pr', '42', '--mode', 'enforce');
  assert.deepEqual({ enforced, valid: recovered.valid, eligible: recovered.eligible, reasons: recovered.reasons },
    { enforced: 1, valid: true, eligible: false, reasons: ['no-required-features'] });
  await refuse('100', ['pr', 'merge', '--risk-auto']);
  await refuse('0', ['land', 'merge', '--mode', 'full', '--risk-auto']);
  assert.deepEqual(gh.readCalls(), []);
});
