import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { boundedTimeout, diagnoseFeature } from './feature-ready.js';
import type { StepOutcome } from './service-outcome.js';

interface Attempt {
  readonly takes?: number;
  readonly exitCode?: number | null;
  readonly timedOut?: boolean;
  readonly signal?: NodeJS.Signals;
  readonly tail?: string;
}

function outcome(number: number, attempt: Attempt): StepOutcome {
  const { exitCode = 1, timedOut = false, signal = null, tail = `attempt ${number}` } = attempt;
  return {
    evidence: { command: 'diagnose', exitCode, timedOut, stdoutSha256: `attempt-${number}`, stderrSha256: '' },
    tail,
    signal,
    stoppedByRunner: false,
  };
}

function harness(...attempts: readonly Attempt[]) {
  let time = 5000;
  const budgets: number[] = [];
  const sleeps: number[] = [];
  return {
    budgets,
    sleeps,
    elapsed: () => time - 5000,
    advance: (ms: number): void => {
      time += ms;
    },
    clock: {
      now: () => time,
      sleep: (ms: number): Promise<void> => {
        sleeps.push(ms);
        time += ms;
        return Promise.resolve();
      },
    },
    probe: (remainingMs: number): Promise<StepOutcome> => {
      budgets.push(remainingMs);
      const attempt = attempts[budgets.length - 1];
      if (attempt === undefined) return Promise.reject(new Error('unexpected probe'));
      time += attempt.takes ?? 10;
      return Promise.resolve(outcome(budgets.length, attempt));
    },
  };
}

const live = (): boolean => false;

describe('boundedTimeout', () => {
  const cases: readonly (readonly [string, number | undefined, number])[] = [
    ['an omitted value', undefined, 30_000],
    ['zero', 0, 30_000],
    ['a negative value', -5, 30_000],
    ['NaN', Number.NaN, 30_000],
    ['infinity', Number.POSITIVE_INFINITY, 30_000],
    ['negative infinity', Number.NEGATIVE_INFINITY, 30_000],
    ['a fraction below one', 0.5, 1],
    ['a fraction above one', 1500.9, 1500],
    ['the maximum', 300_000, 300_000],
    ['above the maximum', 300_001, 300_000],
  ];
  for (const [name, requested, expected] of cases) {
    it(`bounds ${name}`, () => {
      assert.equal(boundedTimeout(requested === undefined ? {} : { timeoutMs: requested }), expected);
    });
  }
});

describe('diagnoseFeature without a service', () => {
  it('is ready after one successful probe with the full budget', async () => {
    const run = harness({ exitCode: 0 });
    const result = await diagnoseFeature({ timeoutMs: 1000, probe: run.probe, clock: run.clock });
    assert.deepEqual(result, { ready: true, evidence: outcome(1, { exitCode: 0 }).evidence });
    assert.deepEqual(run.budgets, [1000]);
    assert.deepEqual(run.sleeps, []);
  });

  it('works with the default clock', async () => {
    const result = await diagnoseFeature({ timeoutMs: 30_000, probe: () => Promise.resolve(outcome(1, { exitCode: 0 })) });
    assert.equal(result.ready, true);
  });

  it('fails after one probe with the trimmed tail', async () => {
    const run = harness({ tail: '\n  port closed \n' });
    const result = await diagnoseFeature({ timeoutMs: 1000, probe: run.probe, clock: run.clock });
    assert.deepEqual(result, { ready: false, evidence: outcome(1, {}).evidence, reason: 'Diagnose failed: port closed' });
    assert.deepEqual(run.budgets, [1000]);
    assert.deepEqual(run.sleeps, []);
  });

  it('keeps the reason nonempty when the probe printed nothing', async () => {
    const run = harness({ tail: '  \n' });
    const result = await diagnoseFeature({ timeoutMs: 1000, probe: run.probe, clock: run.clock });
    assert.equal(result.ready === false && result.reason, 'Diagnose failed: the probe produced no output.');
  });
});

describe('diagnoseFeature readiness', () => {
  const rejected: readonly (readonly [string, Attempt])[] = [
    ['a zero exit that timed out', { exitCode: 0, timedOut: true }],
    ['a zero exit with a signal', { exitCode: 0, signal: 'SIGTERM' }],
    ['a zero exit after the deadline', { exitCode: 0, takes: 1001 }],
  ];
  for (const [name, attempt] of rejected) {
    it(`rejects ${name}`, async () => {
      const run = harness(attempt);
      const result = await diagnoseFeature({ timeoutMs: 1000, probe: run.probe, clock: run.clock });
      assert.equal(result.ready, false);
    });
  }

  it('accepts a success that finishes exactly on the deadline', async () => {
    const run = harness({ exitCode: 0, takes: 1000 });
    const result = await diagnoseFeature({ timeoutMs: 1000, probe: run.probe, serviceExited: live, clock: run.clock });
    assert.equal(result.ready, true);
  });
});

describe('diagnoseFeature with a service', () => {
  const final: readonly (readonly [string, Attempt])[] = [
    ['a timed out probe', { exitCode: null, timedOut: true, signal: 'SIGKILL' }],
    ['a success past the deadline', { exitCode: 0, takes: 1001 }],
    ['a failure on the deadline', { takes: 1000 }],
  ];
  for (const [name, attempt] of final) {
    it(`does not retry ${name}`, async () => {
      const run = harness(attempt);
      const result = await diagnoseFeature({ timeoutMs: 1000, probe: run.probe, serviceExited: live, clock: run.clock });
      assert.equal(result.ready, false);
      assert.deepEqual(run.budgets, [1000]);
      assert.deepEqual(run.sleeps, []);
    });
  }

  it('does not wait once the service has exited', async () => {
    const run = harness({});
    const result = await diagnoseFeature({ timeoutMs: 1000, probe: run.probe, serviceExited: () => true, clock: run.clock });
    assert.equal(result.ready, false);
    assert.deepEqual(run.budgets, [1000]);
    assert.deepEqual(run.sleeps, []);
  });

  it('does not probe again when the service exits during the wait', async () => {
    const run = harness({});
    const serviceExited = (): boolean => run.sleeps.length > 0;
    const result = await diagnoseFeature({ timeoutMs: 1000, probe: run.probe, serviceExited, clock: run.clock });
    assert.deepEqual(result, { ready: false, evidence: outcome(1, {}).evidence, reason: 'Diagnose failed: attempt 1' });
    assert.deepEqual(run.budgets, [1000]);
    assert.deepEqual(run.sleeps, [100]);
  });

  it('retries with a shrinking budget until ready', async () => {
    const run = harness({}, { exitCode: null, signal: 'SIGSEGV' }, { exitCode: 0 });
    const result = await diagnoseFeature({ timeoutMs: 1000, probe: run.probe, serviceExited: live, clock: run.clock });
    assert.deepEqual(result, { ready: true, evidence: outcome(3, { exitCode: 0 }).evidence });
    assert.deepEqual(run.budgets, [1000, 890, 780]);
    assert.deepEqual(run.sleeps, [100, 100]);
  });

  it('caps the last wait at the deadline and reports the last probe', async () => {
    const run = harness({}, {}, {});
    const result = await diagnoseFeature({ timeoutMs: 250, probe: run.probe, serviceExited: live, clock: run.clock });
    assert.deepEqual(result, { ready: false, evidence: outcome(3, {}).evidence, reason: 'Diagnose failed: attempt 3' });
    assert.deepEqual(run.budgets, [250, 140, 30]);
    assert.deepEqual(run.sleeps, [100, 100, 20]);
    assert.equal(run.elapsed(), 250);
  });

  it('passes whole milliseconds to a retry', async () => {
    const run = harness({ takes: 10.5 }, { exitCode: 0 });
    await diagnoseFeature({ timeoutMs: 250, probe: run.probe, serviceExited: live, clock: run.clock });
    assert.deepEqual(run.budgets, [250, 139]);
  });

  it('does not probe with less than one millisecond left', async () => {
    const run = harness({ takes: 0.5 });
    const result = await diagnoseFeature({ timeoutMs: 101, probe: run.probe, serviceExited: live, clock: run.clock });
    assert.equal(result.ready, false);
    assert.deepEqual(run.budgets, [101]);
    assert.deepEqual(run.sleeps, [100]);
  });
});

describe('diagnoseFeature with a slow service check', () => {
  const slowCheck = async (timeoutMs: number) => {
    const run = harness({ takes: 0 }, { exitCode: 0, takes: 0 });
    const serviceExited = (): boolean => {
      run.advance(2);
      return false;
    };
    const result = await diagnoseFeature({ timeoutMs, probe: run.probe, serviceExited, clock: run.clock });
    return { run, result };
  };

  const expired: readonly (readonly [number, number])[] = [
    [5, 3],
    [103, 100],
    [104, 100],
  ];
  for (const [timeoutMs, wait] of expired) {
    it(`does not retry when the check uses up a ${timeoutMs} ms budget`, async () => {
      const { run, result } = await slowCheck(timeoutMs);
      assert.deepEqual(result, { ready: false, evidence: outcome(1, {}).evidence, reason: 'Diagnose failed: attempt 1' });
      assert.deepEqual(run.budgets, [timeoutMs]);
      assert.deepEqual(run.sleeps, [wait]);
    });
  }

  it('retries with the time left after the check', async () => {
    const { run, result } = await slowCheck(105);
    assert.equal(result.ready, true);
    assert.deepEqual(run.budgets, [105, 1]);
    assert.deepEqual(run.sleeps, [100]);
  });

  it('does not wait when the check passes the deadline', async () => {
    const run = harness({ takes: 0 });
    const serviceExited = (): boolean => {
      run.advance(6);
      return false;
    };
    const result = await diagnoseFeature({ timeoutMs: 5, probe: run.probe, serviceExited, clock: run.clock });
    assert.equal(result.ready, false);
    assert.deepEqual(run.sleeps, []);
  });
});
