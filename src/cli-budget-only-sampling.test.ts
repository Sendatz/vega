import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewedBudgetOnlyRepo } from './cli-budget-only-sampling.test.fixture.js';

test('a budget-only candidate sampled for review is refused until it is issued at 0 percent', async (t) => {
  const { gh, run, refuse } = await reviewedBudgetOnlyRepo(t);
  for (const percent of ['100', '0']) {
    assert.equal((await run(percent, 'pr', 'verify-features', '--pr', '42', '--by', 'reviewer')).code, 0);
    const { report: shadow } = await run(percent, 'pr', 'check-features', '--pr', '42', '--mode', 'shadow');
    assert.deepEqual({ valid: shadow.valid, eligible: shadow.eligible, reasons: shadow.reasons },
      { valid: true, eligible: false, reasons: ['no-required-features'] }, percent);
    for (const alias of [['pr', 'merge', '--merge-queue'], ['land', 'merge', '--mode', 'full', '--auto-merge']]) {
      await refuse(percent, alias);
    }
  }
  assert.deepEqual(gh.readCalls(), []);
});
