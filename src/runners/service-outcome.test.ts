import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { serviceFailure, type FeatureDriverStep, type Shutdown, type StepOutcome } from './service-outcome.js';

const TIMEOUT = 'Service exceeded its lifetime limit.';
const EARLY_ZERO = 'Service exited before teardown; the start command must stay in the foreground.';
const NO_STATUS = 'Service ended without an exit status.';
const SIGNALLED = 'Service exited with a signal.';

function step(overrides: Partial<FeatureDriverStep> = {}): FeatureDriverStep {
  return { command: 'service', exitCode: 0, timedOut: false, stdoutSha256: '', stderrSha256: '', ...overrides };
}

function exited(exitCode: number, overrides: Partial<FeatureDriverStep> = {}): StepOutcome {
  return { evidence: step({ exitCode, ...overrides }), tail: '', signal: null, stoppedByRunner: false };
}

function signalled(signal: NodeJS.Signals | null, stoppedByRunner = false): StepOutcome {
  return { evidence: step({ exitCode: null }), tail: '', signal, stoppedByRunner };
}

function shutdown(overrides: Partial<Shutdown> = {}): Shutdown {
  return { endedEarly: false, operation: 'change', teardown: step(), teardownDeclared: true, ...overrides };
}

describe('serviceFailure lifetime limit', () => {
  const otherwiseAccepted: readonly (readonly [string, StepOutcome])[] = [
    ['a zero exit', exited(0, { timedOut: true })],
    ['an accepted 143 exit', exited(143, { timedOut: true })],
    ['a nonzero exit', exited(1, { timedOut: true })],
    ['a runner stop', { ...signalled('SIGKILL', true), evidence: step({ exitCode: null, timedOut: true }) }],
    ['no exit status', { ...signalled(null), evidence: step({ exitCode: null, timedOut: true }) }],
  ];
  for (const [name, outcome] of otherwiseAccepted) {
    it(`takes precedence over ${name}`, () => {
      assert.equal(serviceFailure(outcome, shutdown()), TIMEOUT);
    });
  }
});

describe('serviceFailure zero exit', () => {
  it('accepts a service that lived until teardown', () => {
    assert.equal(serviceFailure(exited(0), shutdown()), undefined);
    assert.equal(serviceFailure(exited(0), shutdown({ operation: 'baseline' })), undefined);
  });

  it('rejects a service that exited before teardown', () => {
    assert.equal(serviceFailure(exited(0), shutdown({ endedEarly: true })), EARLY_ZERO);
  });
});

describe('serviceFailure nonzero exit', () => {
  it('accepts 143 from a change that was alive until a successful teardown', () => {
    assert.equal(serviceFailure(exited(143), shutdown()), undefined);
  });

  const rejected: readonly (readonly [string, Partial<Shutdown>])[] = [
    ['the baseline', { operation: 'baseline' }],
    ['a service that ended early', { endedEarly: true }],
    ['a failed teardown', { teardown: step({ exitCode: 1 }) }],
    ['a teardown without an exit status', { teardown: step({ exitCode: null }) }],
    ['a missing teardown', { teardown: undefined, teardownDeclared: false }],
  ];
  for (const [name, overrides] of rejected) {
    it(`rejects 143 for ${name}`, () => {
      assert.equal(serviceFailure(exited(143), shutdown(overrides)), 'Service exited with 143.');
    });
  }

  it('rejects other nonzero codes even after a successful teardown', () => {
    assert.equal(serviceFailure(exited(1), shutdown()), 'Service exited with 1.');
    assert.equal(serviceFailure(exited(137), shutdown()), 'Service exited with 137.');
  });

  it('reports the exit code even when the runner stopped the service', () => {
    assert.equal(serviceFailure({ ...exited(2), stoppedByRunner: true }, shutdown()), 'Service exited with 2.');
  });
});

describe('serviceFailure without an exit code', () => {
  it('rejects a service with neither exit code nor signal', () => {
    assert.equal(serviceFailure(signalled(null), shutdown()), NO_STATUS);
    assert.equal(serviceFailure(signalled(null, true), shutdown()), NO_STATUS);
  });

  it('accepts a stop initiated by the runner', () => {
    assert.equal(serviceFailure(signalled('SIGKILL', true), shutdown({ teardownDeclared: false, teardown: undefined })), undefined);
    assert.equal(serviceFailure(signalled('SIGKILL', true), shutdown({ endedEarly: true })), undefined);
  });

  for (const signal of ['SIGTERM', 'SIGINT', 'SIGKILL'] as const) {
    it(`accepts ${signal} only as a request from a declared teardown of a live service`, () => {
      assert.equal(serviceFailure(signalled(signal), shutdown()), undefined);
      assert.equal(serviceFailure(signalled(signal), shutdown({ operation: 'baseline' })), undefined);
      assert.equal(serviceFailure(signalled(signal), shutdown({ endedEarly: true })), SIGNALLED);
      assert.equal(serviceFailure(signalled(signal), shutdown({ teardownDeclared: false, teardown: undefined })), SIGNALLED);
    });
  }

  for (const signal of ['SIGHUP', 'SIGQUIT', 'SIGABRT', 'SIGSEGV'] as const) {
    it(`rejects ${signal} after a declared teardown`, () => {
      assert.equal(serviceFailure(signalled(signal), shutdown()), SIGNALLED);
    });
  }
});
