import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { TestRunResult } from '../types.js';
import {
  createSingleModeContext, gateWithPrepared, structured, type PreparedGateContext,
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

test('accepts finite fractional durations and rejects malformed structured durations', async () => {
  assert.ok(explicitCtx);
  const positive = await gateWithPrepared(explicitCtx, structured({ durationMs: 0.25 }));
  assert.equal(positive.outcome.status, 'pass');

  const invalid = [Number.NaN, Number.POSITIVE_INFINITY, -1, '1', null];
  for (const durationMs of invalid) {
    const result = { ...structured(), durationMs } as unknown as TestRunResult;
    const { outcome } = await gateWithPrepared(explicitCtx, result);
    assert.equal(outcome.status, 'fail', String(durationMs));
  }
});
