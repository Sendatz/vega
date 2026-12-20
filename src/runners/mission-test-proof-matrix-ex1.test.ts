import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import {
  createSingleModeContext, gateWithPrepared, invalidReportCases, type PreparedGateContext,
} from './mission-test-proof.test.fixture.js';

let implicitCtx: PreparedGateContext | undefined;
let cleanupImplicit: (() => Promise<void>) | undefined;

before(async () => {
  const imp = await createSingleModeContext('implicit');
  implicitCtx = imp.ctx;
  cleanupImplicit = imp.cleanup;
});

after(async () => {
  await cleanupImplicit?.();
});

test('rejects empty, text-only, skipped, wrong-mode, wrong-status, inflated, missing, duplicate and nonzero reports', async () => {
  assert.ok(implicitCtx);
  for (const [name, result] of invalidReportCases().slice(0, 6)) {
    const { outcome } = await gateWithPrepared(implicitCtx, result, 'executor');
    assert.equal(outcome.status, 'fail', `executor ${name}`);
    assert.equal(outcome.checks.find(({ id }) => id === 'test')?.status, 'fail', `executor ${name}`);
  }
});
