import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import {
  createDualModeContext, execution, gateWithPrepared, structured, tap, type PreparedGateContext,
} from './mission-test-proof.test.fixture.js';

let explicitCtx: PreparedGateContext | undefined;
let implicitCtx: PreparedGateContext | undefined;
let cleanupDual: (() => Promise<void>) | undefined;

before(async () => {
  const dual = await createDualModeContext();
  explicitCtx = dual.explicitCtx;
  implicitCtx = dual.implicitCtx;
  cleanupDual = dual.cleanup;
});

after(async () => {
  await cleanupDual?.();
});

test('requires executed TAP evidence from callback and executor in both unit mode routes', async () => {
  assert.ok(explicitCtx && implicitCtx);
  for (const [mode, ctx] of [['explicit', explicitCtx], ['implicit', implicitCtx]] as const) {
    for (const route of ['callback', 'executor'] as const) {
      const { outcome } = await gateWithPrepared(ctx, { exitCode: 0, stdout: tap, stderr: '' }, route);
      assert.equal(outcome.status, 'pass', `${mode} ${route}`);
      assert.equal(outcome.checks.find(({ id }) => id === 'test')?.status, 'pass');
    }
  }
});

test('keeps mission gate identity fields when a structured callback returns extra fields', async () => {
  assert.ok(explicitCtx);
  const value = Object.assign(structured(), { id: 'forged', rogue: 'ignored' });
  const { outcome } = await gateWithPrepared(explicitCtx, value);
  const check = outcome.checks.find(({ id }) => id === 'test');
  assert.equal(check?.id, 'test');
  assert.equal(check?.status, 'pass');
  assert.equal(Object.hasOwn(check ?? {}, 'rogue'), false);
  assert.equal(Object.hasOwn(check ?? {}, 'tool'), false);
});

test('explains incomplete structured metadata without claiming execution succeeded', async () => {
  assert.ok(explicitCtx);
  const { execution: ignored, ...result } = structured();
  assert.deepEqual(ignored, execution);
  const { outcome } = await gateWithPrepared(explicitCtx, result);
  assert.match(outcome.checks.find(({ id }) => id === 'test')?.summary ?? '', /incomplete|missing|invalid/i);
});
