import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { withBudgetOnlyCandidate } from './cli-budget-only-recovery.test.fixture.js';

test('an empty feature map is never admitted unattended despite a current proof, an opt-in or a 0 percent audit', async (t) => {
  await withBudgetOnlyCandidate(t, async ({ driverLog, current, hold, issue, land }) => {
    assert.equal((await issue()).valid, true);
    const admitted: readonly NodeJS.ProcessEnv[] = [
      {},
      { SVEGA_AUDIT_PERCENT: '100' },
      { SVEGA_UNATTENDED_FEATURES: 'unrelated', SVEGA_AUDIT_PERCENT: '0' },
    ];
    for (const settings of admitted) assert.deepEqual(await land(settings), current, JSON.stringify(settings));

    await assert.rejects(land({ SVEGA_AUDIT_PERCENT: '101' }), /SVEGA_AUDIT_PERCENT/u);
    await assert.rejects(land({ SVEGA_UNATTENDED_FEATURES: 'unrelated' }), /SVEGA_AUDIT_PERCENT/u);
    await assert.rejects(land({ SVEGA_UNATTENDED_FEATURES: '', SVEGA_AUDIT_PERCENT: '0' }), /SVEGA_UNATTENDED_FEATURES/u);

    await hold('*');
    await hold('@release');
    assert.deepEqual(await land(), { ...current, reasons: ['no-required-features', 'feature-held', 'release-held'] });
    assert.equal(existsSync(driverLog), false);
  });
});
