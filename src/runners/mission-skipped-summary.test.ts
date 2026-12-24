import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { TestRunResult } from '../types.js';
import {
  createDualModeContext, execution, gateWithPrepared, structured, tap, type PreparedGateContext,
} from './mission-test-proof.test.fixture.js';

const skippedTap = tap.replace('ok 1 - adds', 'ok 1 - adds # SKIP').replace('# pass 1', '# pass 0').replace('# skipped 0', '# skipped 1');
const skippedExecution = { ...execution, status: 'skipped' as const, passed: 0, skipped: 1 };
const skippedResult = (overrides: Partial<TestRunResult> = {}) =>
  structured({ execution: skippedExecution, stdout: skippedTap, ...overrides });

let contexts: readonly PreparedGateContext[] = [];
let cleanup: (() => Promise<void>) | undefined;

before(async () => {
  const dual = await createDualModeContext();
  contexts = [dual.explicitCtx, dual.implicitCtx];
  cleanup = dual.cleanup;
});

after(async () => {
  await cleanup?.();
});

async function testCheck(ctx: PreparedGateContext, result: TestRunResult) {
  const { outcome } = await gateWithPrepared(ctx, result);
  const check = outcome.checks.find(({ id }) => id === 'test');
  return { gate: outcome.status, status: check?.status, summary: check?.summary };
}

test('diagnoses a proven all-skipped structured run as skipped and keeps the gate closed', async () => {
  assert.equal(contexts.length, 2);
  for (const ctx of contexts) {
    assert.deepEqual(await testCheck(ctx, structured()), { gate: 'pass', status: 'pass', summary: undefined });
    assert.deepEqual(await testCheck(ctx, skippedResult()), {
      gate: 'fail', status: 'fail', summary: 'Test execution evidence was not proven (skipped).',
    });
  }
});

test('does not diagnose conflicting or malformed skipped reports as proven', async () => {
  const [ctx] = contexts;
  assert.ok(ctx);
  const cases: readonly [string, TestRunResult][] = [
    ['inflated counts', skippedResult({ execution: { ...skippedExecution, total: 2, skipped: 2 } })],
    ['wrong mode', skippedResult({ mode: 'integration' })],
    ['wrong status', skippedResult({ status: 'fail' })],
    ['passing output', skippedResult({ stdout: tap })],
    ['no output', skippedResult({ stdout: '' })],
    ['missing count', skippedResult({ execution: { status: 'skipped', format: 'tap', total: 1, skipped: 1 } })],
    ['blank command', skippedResult({ command: ' ' })],
  ];
  for (const [name, result] of cases) {
    assert.deepEqual(await testCheck(ctx, result), {
      gate: 'fail', status: 'fail', summary: 'Test execution metadata was incomplete or invalid.',
    }, name);
  }
});
