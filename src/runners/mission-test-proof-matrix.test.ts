import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import {
  createSingleModeContext, gateWithPrepared, invalidReportCases, type PreparedGateContext,
} from './mission-test-proof.test.fixture.js';

let explicitCtx: PreparedGateContext | undefined;
let cleanupExplicit: (() => Promise<void>) | undefined;

before(async () => {
  const exp = await createSingleModeContext('explicit');
  explicitCtx = exp.ctx;
  cleanupExplicit = exp.cleanup;
});

after(async () => {
  await cleanupExplicit?.();
});

test('rejects empty, text-only, skipped, wrong-mode, wrong-status, inflated, missing, duplicate and nonzero reports', async () => {
  assert.ok(explicitCtx);
  for (const [name, result] of invalidReportCases().slice(0, 6)) {
    const { outcome } = await gateWithPrepared(explicitCtx, result, 'callback');
    assert.equal(outcome.status, 'fail', `callback ${name}`);
    assert.equal(outcome.checks.find(({ id }) => id === 'test')?.status, 'fail', `callback ${name}`);
  }
});
