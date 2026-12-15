import assert from 'node:assert/strict';
import test from 'node:test';
import type { ReproProof, TestExecutionEvidence } from '../types.js';
import { reproProofGap, type ReproProofGap, type ReproRerun } from './repro-proof.js';
import type { ReproRun } from './work.js';

const COMMAND = Object.freeze(['node', '--test', 'tax.test.js']);
const SUCCESS: TestExecutionEvidence = Object.freeze({ status: 'success', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 });

function recorded(extra: Partial<ReproProof> = {}): ReproProof {
  return Object.freeze({
    command: COMMAND, exitCode: 1, stdoutDigest: 'd'.repeat(64), stderrDigest: 'e'.repeat(64), baseSha: 'a'.repeat(40),
    expectation: 'fail', isolated: false, durationMs: 5, ranAt: '2026-01-01T00:00:00.000Z', ...extra,
  });
}

function rerun(run: Partial<ReproRun> = {}, extra: Partial<Omit<ReproRerun, 'run'>> = {}): ReproRerun {
  return Object.freeze({
    run: Object.freeze({
      command: COMMAND, exitCode: 0, timedOut: false, stdoutDigest: 'f'.repeat(64), stderrDigest: 'e'.repeat(64),
      baseSha: 'a'.repeat(40), isolated: false, durationMs: 5, ...run,
    }),
    execution: SUCCESS, stdoutTruncated: false, stderrTruncated: false, ...extra,
  });
}

const skipped: TestExecutionEvidence = { status: 'skipped', format: 'tap', total: 1, passed: 0, failed: 0, skipped: 1, cancelled: 0 };
const script = Object.freeze(['node', 'repro.js']);

const rows: readonly (readonly [string, ReproProof, ReproRerun, boolean, ReproProofGap | undefined])[] = [
  ['G1 the same command passes after failing on the base', recorded(), rerun(), false, undefined],
  ['G2 another command', recorded(), rerun({ command: ['node', '--test', 'other.test.js'] }), false, 'command'],
  ['G3 an extra argument', recorded(), rerun({ command: [...COMMAND, '--test-only'] }), false, 'command'],
  ['G4 a missing argument', recorded(), rerun({ command: ['node', '--test'] }), false, 'command'],
  ['G5 the same arguments in another order', recorded(), rerun({ command: ['node', 'tax.test.js', '--test'] }), false, 'command'],
  ['G6 an argument that differs only in case', recorded(), rerun({ command: ['Node', '--test', 'tax.test.js'] }), false, 'command'],
  ['G7 an argument with a trailing space', recorded(), rerun({ command: ['node', '--test', 'tax.test.js '] }), false, 'command'],
  ['G8 isolation changed', recorded(), rerun({ isolated: true }), false, 'isolation'],
  ['G9 the command differs and isolation changed: command first', recorded(), rerun({ command: ['node'], isolated: true }), false, 'command'],
  ['G10 the base run passed', recorded({ expectation: 'pass', exitCode: 0 }), rerun(), false, 'no-base-failure'],
  ['G11 isolation is checked before the base result', recorded({ expectation: 'pass', exitCode: 0 }), rerun({ isolated: true }), false, 'isolation'],
  ['G12 timed out with exit 0', recorded(), rerun({ timedOut: true }), false, 'timed-out'],
  ['G13 the base result is checked before the timeout', recorded({ expectation: 'pass', exitCode: 0 }), rerun({ timedOut: true }), false, 'no-base-failure'],
  ['G14 timed out and signalled: timeout first', recorded(), rerun({ timedOut: true, exitCode: null, signal: 'SIGTERM' }), false, 'timed-out'],
  ['G15 signalled with no exit code', recorded(), rerun({ exitCode: null, signal: 'SIGKILL' }), false, 'signal'],
  ['G16 signalled with exit 0', recorded(), rerun({ signal: 'SIGTERM' }), false, 'signal'],
  ['G17 exit 1', recorded(), rerun({ exitCode: 1 }), false, 'exit'],
  ['G18 no exit code without a signal or timeout', recorded(), rerun({ exitCode: null }), false, 'exit'],
  ['G19 a null signal is no signal', recorded(), rerun({ signal: null }), false, undefined],
  ['G20 stdout cut at the capture limit', recorded(), rerun({}, { stdoutTruncated: true }), false, 'truncated'],
  ['G21 stderr cut at the capture limit', recorded(), rerun({}, { stderrTruncated: true }), false, 'truncated'],
  ['G22 the exit code is checked before truncation', recorded(), rerun({ exitCode: 2 }, { stdoutTruncated: true }), false, 'exit'],
  ['G23 truncation is checked before the evidence', recorded(), rerun({}, { stdoutTruncated: true, execution: skipped }), false, 'truncated'],
  ['G24 a syntax check never counts', recorded({ command: ['node', '--check', 'tax.js'] }),
    rerun({ command: ['node', '--check', 'tax.js'] }), false, 'not-exercised'],
  ['G25 every test skipped', recorded(), rerun({}, { execution: skipped }), false, 'not-exercised'],
  ['G26 a test command with unknown evidence', recorded(), rerun({}, { execution: { status: 'unknown' } }), false, 'not-exercised'],
  ['G27 failure evidence with exit 0', recorded(), rerun({}, { execution: { status: 'failure' } }), false, 'not-exercised'],
  ['G28 a silent script counts when no report is needed', recorded({ command: script }),
    rerun({ command: script }, { execution: { status: 'unknown' } }), false, undefined],
  ['G29 a silent script does not count when a report is needed', recorded({ command: script }),
    rerun({ command: script }, { execution: { status: 'unknown' } }), true, 'not-exercised'],
  ['G30 a changed base without a verified relationship is held', recorded({ baseSha: 'b'.repeat(40) }), rerun({ baseSha: 'c'.repeat(40) }), false, 'base'],
];

for (const [name, proof, run, needsReport, expected] of rows) {
  test(name, () => assert.equal(reproProofGap(proof, run, needsReport, { kind: 'bug' }), expected));
}

test('G31 a confirmed ancestor permits a rerun on a later trunk', () => {
  const later = rerun({ baseSha: 'c'.repeat(40) });
  assert.equal(reproProofGap(recorded(), later, false, { kind: 'bug', recordedBaseIsAncestor: true }), undefined);
  assert.equal(reproProofGap(recorded(), later, false, { kind: 'bug', recordedBaseIsAncestor: false }), 'base');
});

test('G32 a change can keep a passing base as regression evidence', () => {
  const regression = recorded({ expectation: 'pass', exitCode: 0 });
  assert.equal(reproProofGap(regression, rerun(), true, { kind: 'change' }), undefined);
  assert.equal(reproProofGap(regression, rerun(), true, { kind: 'bug' }), 'no-base-failure');
  assert.equal(reproProofGap(recorded(), rerun(), true, { kind: 'change' }), 'no-base-pass');
  assert.equal(reproProofGap(recorded({ expectation: 'pass' }), rerun(), true, { kind: 'change' }), 'no-base-pass');
});

test('G33 the expectation alone cannot establish a base failure', () => {
  for (const exitCode of [0, -1, 126, 127, 1.5, Number.NaN]) {
    assert.equal(reproProofGap(recorded({ exitCode }), rerun(), true, { kind: 'bug' }), 'no-base-failure');
  }
  assert.equal(reproProofGap(recorded({ command: [] }), rerun({ command: [] }), false, { kind: 'bug' }), 'command');
});

test('G34 checking mutable evidence leaves the inputs unchanged', () => {
  const input = structuredClone({ proof: recorded(), result: rerun() });
  const original = structuredClone(input);
  assert.equal(reproProofGap(input.proof, input.result, true, { kind: 'bug' }), undefined);
  assert.deepEqual(input, original);
});
