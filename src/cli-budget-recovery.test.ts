import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { withBudgetOnlyCandidate } from './cli-budget-only-recovery.test.fixture.js';

test('a manual budget receipt blocks direct and queued landings before and after recovery until verify-features issues again', async (t) => {
  await withBudgetOnlyCandidate(t, async ({ driverLog, current, outdated, hold, resolve, issue, issueManually, land }) => {
    const ordinary = await issue();
    await resolve(await hold('*'));
    await resolve(await hold('@release'));

    const manual = await issueManually();
    assert.equal(manual.valid, true, manual.reasons.join('\n'));
    assert.equal(manual.receipt?.receiptDigest, ordinary.testBudgetDigest);
    assert.deepEqual(await land(), outdated, 'a manual receipt');

    const recovered = await issue();
    assert.equal(recovered.valid, true, recovered.reasons.join('\n'));
    assert.notEqual(recovered.testBudgetDigest, ordinary.testBudgetDigest);

    const replacement = await issueManually();
    assert.equal(replacement.valid, true, replacement.reasons.join('\n'));
    assert.equal(replacement.receipt?.receiptDigest, ordinary.testBudgetDigest);
    assert.deepEqual(await land(), outdated, 'a manual receipt issued after both resolutions that replaced a current one');

    const reissued = await issue();
    assert.equal(reissued.testBudgetDigest, recovered.testBudgetDigest);
    assert.deepEqual(await land(), current, 'verify-features run again after the manual receipt');
    assert.equal(existsSync(driverLog), false);
  });
});
