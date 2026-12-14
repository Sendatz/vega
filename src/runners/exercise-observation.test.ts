import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { FeatureOracle } from '../core/feature-oracle.js';
import { INEXACT_NUMBER } from '../core/observation-json.js';
import { assessExercise } from './exercise-observation.js';
import type { StepOutcome } from './service-outcome.js';

const oracle: FeatureOracle = { expected: false, before: { value: null } };
const exitReason = 'Exercise exited with 1: failed';

function step(exitCode: number | null, timedOut = false): StepOutcome {
  return {
    evidence: { command: 'exercise', exitCode, timedOut, stdoutSha256: '', stderrSha256: '' },
    signal: null, stoppedByRunner: false, tail: '  failed\n',
  };
}

async function assess(exitCode: 0 | 1, input: string | Uint8Array | undefined, approved = oracle) {
  let reads = 0;
  const result = await assessExercise(step(exitCode), approved, 250, async () => {
    reads += 1;
    return typeof input === 'string' ? new TextEncoder().encode(input) : input;
  });
  assert.equal(reads, 1);
  return result;
}

it('compares nested objects by value and preserves the order of arrays', async () => {
  const expected = { rows: [{ a: 1, b: 2 }, false] };
  assert.deepEqual(await assess(0, '{"rows":[{"b":2,"a":1},false]}', { expected }), {
    reasons: [], observed: expected, matchedBefore: false,
  });
  assert.deepEqual(await assess(0, '{"rows":[false,{"a":1,"b":2}]}', { expected }), {
    reasons: ['Observed JSON does not match the expected value.'],
    observed: { rows: [false, { a: 1, b: 2 }] }, matchedBefore: false,
  });
});

it('preserves the exercise result for false and null on both eligible exits', async () => {
  assert.deepEqual(await assess(0, 'false'), { reasons: [], observed: false, matchedBefore: false });
  assert.deepEqual(await assess(0, 'null'), {
    reasons: ['Observed JSON does not match the expected value.'], observed: null, matchedBefore: false,
  });
  assert.deepEqual(await assess(1, 'null'), { reasons: [exitReason], observed: null, matchedBefore: true });
  assert.deepEqual(await assess(1, 'false'), {
    reasons: [exitReason, 'Observed JSON does not match the approved before observation.'],
    observed: false, matchedBefore: false,
  });
});

it('keeps exit 1 as a failure when reordered keys match the approved before value', async () => {
  const before = { value: { version: 1, ready: false } };
  const result = await assess(1, '{"ready":false,"version":1}', { expected: true, before });
  assert.deepEqual(result, { reasons: [exitReason], observed: before.value, matchedBefore: true });
});

it('distinguishes missing, malformed and inexact observations and retains the exit reason', async () => {
  const cases: readonly [string | Uint8Array | undefined, string][] = [
    [undefined, 'Exercise did not write observed JSON.'],
    ['{', 'Observed JSON is malformed.'],
    [Uint8Array.of(0x22, 0xff, 0x22), 'Observed JSON is malformed.'],
    ['9007199254740993', `Observed JSON ${INEXACT_NUMBER}`],
  ];
  for (const [input, problem] of cases) {
    assert.deepEqual(await assess(0, input), { reasons: [problem], matchedBefore: false });
    assert.deepEqual(await assess(1, input), { reasons: [exitReason, problem], matchedBefore: false });
  }
});

it('skips the reader when a signal or runner stop overrides an otherwise eligible exit', async () => {
  const cases: readonly [StepOutcome, FeatureOracle, RegExp][] = [
    [{ ...step(0, true), signal: 'SIGTERM' }, oracle, /exceeded 250ms/],
    [step(0, true), oracle, /exceeded 250ms/],
    [step(1, true), oracle, /exceeded 250ms/],
    [{ ...step(0), signal: 'SIGTERM' }, oracle, /SIGTERM/],
    [{ ...step(1), signal: 'SIGINT' }, oracle, /SIGINT/],
    [{ ...step(0), stoppedByRunner: true }, oracle, /stopped/],
    [{ ...step(1), stoppedByRunner: true }, oracle, /stopped/],
    [step(null), oracle, /without an exit status/],
    [step(1), { expected: false }, /exited with 1: failed/],
    [step(2), oracle, /exited with 2: failed/],
  ];
  for (const [outcome, approved, diagnostic] of cases) {
    const result = await assessExercise(outcome, approved, 250, async () => assert.fail('unexpected read'));
    assert.match(result.reasons.join(' '), diagnostic);
    assert.equal(result.matchedBefore, false);
    assert.equal('observed' in result, false);
  }
});

it('limits verbose failure output and retains its end', async () => {
  const outcome = { ...step(7), tail: 'x'.repeat(100_000) + 'last line\n' };
  const result = await assessExercise(outcome, oracle, 250, async () => assert.fail('unexpected read'));
  const reason = result.reasons.join(' ');
  assert.match(reason, /^Exercise exited with 7: .*last line$/);
  assert.ok(reason.length <= 'Exercise exited with 7: '.length + 2_048);
});

it('propagates the original reader error to the caller without retrying', async () => {
  const error = new Error('cannot read observation');
  let reads = 0;
  await assert.rejects(assessExercise(step(1), oracle, 250, async () => {
    reads += 1;
    throw error;
  }), (caught: unknown) => caught === error);
  assert.equal(reads, 1);
});
