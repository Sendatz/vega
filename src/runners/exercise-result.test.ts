import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FeatureOracle } from '../core/feature-oracle.js';
import { INEXACT_NUMBER } from '../core/observation-json.js';
import { exerciseResult, wantsObservation } from './exercise-result.js';
import type { StepOutcome } from './service-outcome.js';

const TIMEOUT_MS = 1000;
const MISSING = 'Exercise did not write observed JSON.';
const MALFORMED = 'Observed JSON is malformed.';
const INEXACT = `Observed JSON ${INEXACT_NUMBER}`;
const NOT_EXPECTED = 'Observed JSON does not match the expected value.';
const NOT_BEFORE = 'Observed JSON does not match the approved before observation.';

const change: FeatureOracle = { expected: { a: 1, list: [1, 2] } };
const baseline: FeatureOracle = { expected: 'after', before: { value: 'before' } };

function outcome(exitCode: number | null, tail = '', timedOut = false): StepOutcome {
  return {
    evidence: { command: 'exercise', exitCode, timedOut, stdoutSha256: '', stderrSha256: '' },
    tail, signal: null, stoppedByRunner: false,
  };
}

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

function run(oracle: FeatureOracle, exitCode: number | null, observed: string | Uint8Array | undefined) {
  const bytes = typeof observed === 'string' ? utf8(observed) : observed;
  return exerciseResult(outcome(exitCode, '  boom \n'), TIMEOUT_MS, oracle, bytes);
}

describe('exerciseResult on exit 0', () => {
  it('accepts the expected value regardless of object key order', () => {
    assert.deepEqual(run(change, 0, '{"list":[1,2],"a":1}'), {
      reasons: [], observed: { a: 1, list: [1, 2] }, matchedBefore: false,
    });
  });

  it('treats array order as significant', () => {
    assert.deepEqual(run(change, 0, '{"a":1,"list":[2,1]}'), {
      reasons: [NOT_EXPECTED], observed: { a: 1, list: [2, 1] }, matchedBefore: false,
    });
  });

  it('compares a baseline run with expected only, not with before', () => {
    assert.deepEqual(run(baseline, 0, '"before"'), { reasons: [NOT_EXPECTED], observed: 'before', matchedBefore: false });
    assert.deepEqual(run(baseline, 0, '"after"'), { reasons: [], observed: 'after', matchedBefore: false });
  });

  it('keeps a written null apart from a missing file', () => {
    const expectsNull: FeatureOracle = { expected: null };
    assert.deepEqual(run(expectsNull, 0, 'null'), { reasons: [], observed: null, matchedBefore: false });
    assert.deepEqual(run(expectsNull, 0, undefined), { reasons: [MISSING], matchedBefore: false });
    assert.deepEqual(run(change, 0, 'null'), { reasons: [NOT_EXPECTED], observed: null, matchedBefore: false });
  });

  it('rejects empty, syntactically broken, and invalid UTF-8 bytes', () => {
    for (const bytes of [new Uint8Array(), utf8('{'), Uint8Array.of(0x22, 0xff, 0x22)]) {
      assert.deepEqual(run(change, 0, bytes), { reasons: [MALFORMED], matchedBefore: false });
    }
  });

  it('rejects a number that cannot be compared exactly', () => {
    assert.deepEqual(run(change, 0, '{"a":9007199254740993}'), { reasons: [INEXACT], matchedBefore: false });
  });
});

describe('exerciseResult on exit 1 with an approved before observation', () => {
  it('matches the before observation and still reports the exit', () => {
    assert.deepEqual(run(baseline, 1, '"before"'), {
      reasons: ['Exercise exited with 1: boom'], observed: 'before', matchedBefore: true,
    });
  });

  it('reports a mismatch after the exit reason, even when the value is the expected one', () => {
    assert.deepEqual(run(baseline, 1, '"after"'), {
      reasons: ['Exercise exited with 1: boom', NOT_BEFORE], observed: 'after', matchedBefore: false,
    });
  });

  it('matches an approved null but not a missing file', () => {
    const nullBefore: FeatureOracle = { expected: 1, before: { value: null } };
    assert.equal(run(nullBefore, 1, 'null').matchedBefore, true);
    assert.deepEqual(run(nullBefore, 1, undefined), {
      reasons: ['Exercise exited with 1: boom', MISSING], matchedBefore: false,
    });
  });

  it('reports unreadable bytes after the exit reason', () => {
    assert.deepEqual(run(baseline, 1, '{'), {
      reasons: ['Exercise exited with 1: boom', MALFORMED], matchedBefore: false,
    });
    assert.deepEqual(run(baseline, 1, '1e999'), {
      reasons: ['Exercise exited with 1: boom', INEXACT], matchedBefore: false,
    });
  });
});

describe('exerciseResult when the observation is not wanted', () => {
  it('ignores the bytes of a change run that exits 1', () => {
    assert.deepEqual(run(change, 1, '{"a":1,"list":[1,2]}'), {
      reasons: ['Exercise exited with 1: boom'], matchedBefore: false,
    });
  });

  it('ignores the bytes of any other nonzero or missing exit code', () => {
    assert.deepEqual(run(baseline, 2, '"before"'), { reasons: ['Exercise exited with 2: boom'], matchedBefore: false });
    assert.deepEqual(run(baseline, null, '"before"'), { reasons: ['Exercise exited with null: boom'], matchedBefore: false });
  });

  it('reports only the timeout, whatever the exit code', () => {
    for (const exitCode of [0, 1, null]) {
      assert.deepEqual(exerciseResult(outcome(exitCode, 'boom', true), TIMEOUT_MS, baseline, utf8('"before"')), {
        reasons: ['Exercise exceeded 1000ms.'], matchedBefore: false,
      });
    }
  });
});

describe('wantsObservation', () => {
  it('asks for the file on exit 0, and on exit 1 only with an approved before', () => {
    assert.equal(wantsObservation(outcome(0), change), true);
    assert.equal(wantsObservation(outcome(0), baseline), true);
    assert.equal(wantsObservation(outcome(1), baseline), true);
    assert.equal(wantsObservation(outcome(1), change), false);
  });

  it('does not ask after a timeout or any other exit', () => {
    assert.equal(wantsObservation(outcome(0, '', true), change), false);
    assert.equal(wantsObservation(outcome(1, '', true), baseline), false);
    assert.equal(wantsObservation(outcome(2), baseline), false);
    assert.equal(wantsObservation(outcome(null), baseline), false);
  });
});
