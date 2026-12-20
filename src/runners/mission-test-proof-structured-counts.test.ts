import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { TestRunResult } from '../types.js';
import {
  createSingleModeContext, execution, gateWithPrepared, structured, type PreparedGateContext,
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

test('requires complete successful callback execution evidence matching fresh TAP counts', async () => {
  assert.ok(explicitCtx);
  const { execution: ignored, ...withoutExecution } = structured();
  assert.deepEqual(ignored, execution);
  const cases: readonly [string, TestRunResult][] = [
    ['absent', withoutExecution],
    ['not-run', structured({ execution: { status: 'not-run' } })],
    ['missing-count', structured({ execution: { status: 'success' } })],
    ['inflated-count', structured({ execution: { ...execution, total: 2 } })],
    ['fail-status', structured({ status: 'fail' })],
    ['wrong-mode', structured({ mode: 'integration' })],
    ['nonzero', structured({ exitCode: 1 })],
  ];
  for (const [name, result] of cases) {
    const { outcome } = await gateWithPrepared(explicitCtx, result);
    assert.equal(outcome.status, 'fail', name);
  }
});
