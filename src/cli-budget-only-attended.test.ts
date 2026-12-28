import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewedBudgetOnlyRepo } from './cli-budget-only-sampling.test.fixture.js';

test('an attended merge lands a budget-only candidate at its exact head after a manual budget check', async (t) => {
  const { head, gh, run } = await reviewedBudgetOnlyRepo(t);
  for (const action of ['verify-budget', 'check-budget']) {
    const { code, report } = await run('0', 'pr', action, '--pr', '42');
    assert.deepEqual({ code, valid: report.valid }, { code: 0, valid: true }, action);
  }
  const writes = () => gh.readCalls().filter((args) => args[0] === 'pr' && args[1] === 'merge');
  assert.equal((await run('0', 'pr', 'check-merge', '--pr', '42')).code, 0);
  assert.deepEqual(writes(), []);
  assert.equal((await run('0', 'pr', 'merge', '--pr', '42')).code, 0);
  assert.deepEqual(writes(), [['pr', 'merge', '42', '--squash', '--match-head-commit', head]]);
});
