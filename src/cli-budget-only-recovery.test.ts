import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { withBudgetOnlyCandidate } from './cli-budget-only-recovery.test.fixture.js';

test('resolved global and release holds block direct and queued landings until verify-features issues again', async (t) => {
  await withBudgetOnlyCandidate(t, async ({ driverLog, current, outdated, hold, resolve, issue, land }) => {
    const ordinary = await issue();
    await resolve(await hold('docs'));
    assert.deepEqual(await land(), current, 'an unrelated resolution');

    await resolve(await hold('*'));
    assert.deepEqual(await land(), outdated, 'a receipt issued before the global resolution');

    const release = await hold('@release');
    const late = await issue(() => resolve(release));
    assert.equal(late.valid, true, late.reasons.join('\n'));
    assert.deepEqual(await land(), outdated, 'an issuance that started before the release resolution');

    const recovered = await issue();
    assert.equal(new Set([ordinary, late, recovered].map(({ testBudgetDigest }) => testBudgetDigest)).size, 3);
    assert.deepEqual(await land(), current, 'a receipt issued after both resolutions');

    assert.equal(existsSync(driverLog), false);
  });
});
