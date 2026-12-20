import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { withAmbientEnv } from '../core/signing-env.js';
import { runMissionGate } from './mission.js';
import {
  createDualModeContext, gateWithPrepared, isolatedGitEnv, tap, type PreparedGateContext,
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

test('uses the executor once for an unset optional callback and preserves required-mode failures', async () => {
  assert.ok(explicitCtx && implicitCtx);
  const optional = explicitCtx;
  const required = implicitCtx;
  let optionalCalls = 0;
  const optionalOutcome = await withAmbientEnv(isolatedGitEnv, () => runMissionGate({
    cacheRoot: optional.cacheRoot, runId: optional.runId, jobId: optional.job.jobId,
    gateVerifier: async () => ({ passed: true }), runTestMode: async () => undefined,
    executor: async ({ args }) => { optionalCalls += 1; assert.deepEqual(args.slice(-3), ['test', '--mode', 'unit']); return { exitCode: 0, stdout: tap, stderr: '' }; },
  }));
  assert.equal(optionalCalls, 1);
  assert.equal(optionalOutcome.status, 'pass');

  let requiredCalls = 0;
  const requiredOutcome = await withAmbientEnv(isolatedGitEnv, () => runMissionGate({
    cacheRoot: required.cacheRoot, runId: required.runId, jobId: required.job.jobId,
    gateVerifier: async () => ({ passed: true }), runTestMode: async () => undefined,
    executor: async () => { requiredCalls += 1; return { exitCode: 0, stdout: tap, stderr: '' }; },
  }));
  assert.equal(requiredCalls, 0);
  assert.equal(requiredOutcome.status, 'fail');
});

test('retains nonzero test diagnostics for retry feedback', async () => {
  assert.ok(explicitCtx);
  const { outcome } = await gateWithPrepared(explicitCtx, { exitCode: 1, stdout: '', stderr: 'unit test: expected 3 retries' }, 'callback');
  const check = outcome.checks.find(({ id }) => id === 'test');
  assert.equal(outcome.status, 'fail');
  assert.equal(check?.stderr, 'unit test: expected 3 retries');
});
