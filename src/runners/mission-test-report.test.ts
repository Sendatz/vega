import assert from 'node:assert/strict';
import test from 'node:test';
import { countOuterReports } from './mission-test-report.js';

const PASS_TAP = 'TAP version 13\n# Subtest: simple\nok 1 - simple\n1..1\n# tests 1\n# pass 1\n# fail 0\n';
const FAIL_TAP = 'TAP version 13\n# Subtest: simple\nnot ok 1 - simple\n1..1\n# tests 1\n# pass 0\n# fail 1\n';
const full = (overrides: Record<string, unknown> = {}) => ({
  tool: 'node-test', mode: 'unit', command: 'node --test', durationMs: 1, exitCode: 0, status: 'pass',
  stdout: PASS_TAP, stderr: '', execution: { status: 'success' }, ...overrides,
});
const FAILED = { status: 'fail', exitCode: 1, stdout: FAIL_TAP, execution: { status: 'failure' } };
const pretty = (overrides: Record<string, unknown> = {}) => JSON.stringify(full(overrides), null, 2);
const line = (overrides: Record<string, unknown> = {}) => JSON.stringify(full(overrides));
const decoded = (overrides: Record<string, unknown> = {}) => {
  const { mode, status, exitCode, stdout, stderr } = full(overrides);
  return { mode, status, exitCode, stdout, stderr };
};
const P = decoded();
const F = decoded(FAILED);

test('O1 one report on stdout and nothing on stderr', () => {
  assert.deepEqual(countOuterReports(pretty(), ''), { kind: 'one', stream: 'stdout', report: P });
});

test('O2 one report on stderr and nothing on stdout', () => {
  assert.deepEqual(countOuterReports('', pretty(FAILED)), { kind: 'one', stream: 'stderr', report: F });
});

test('O3 a success report on stdout and a failure report on stderr are rejected', () => {
  assert.deepEqual(countOuterReports(pretty(), pretty(FAILED)), { kind: 'rejected', stream: 'both', reason: 'multiple' });
  assert.deepEqual(countOuterReports(line(FAILED), line()), { kind: 'rejected', stream: 'both', reason: 'multiple' });
});

test('O4 identical reports on both streams are rejected', () => {
  assert.deepEqual(countOuterReports(line(), line()), { kind: 'rejected', stream: 'both', reason: 'multiple' });
});

test('O5 a log-prefixed failure report on stderr is rejected with its stream', () => {
  assert.deepEqual(countOuterReports(pretty(), `runner: ${line(FAILED)}`), { kind: 'rejected', stream: 'stderr', reason: 'embedded' });
  assert.deepEqual(countOuterReports(pretty(), `npm warn x\n${pretty(FAILED)}`), { kind: 'rejected', stream: 'stderr', reason: 'embedded' });
});

test('O6 a stdout rejection is reported with its reason', () => {
  assert.deepEqual(countOuterReports(`log\n${pretty()}`, ''), { kind: 'rejected', stream: 'stdout', reason: 'embedded' });
  assert.deepEqual(countOuterReports('[1]', ''), { kind: 'rejected', stream: 'stdout', reason: 'json' });
  assert.deepEqual(countOuterReports(pretty().slice(0, -2), ''), { kind: 'rejected', stream: 'stdout', reason: 'cut' });
  assert.deepEqual(countOuterReports(`${pretty()}\n${pretty()}`, ''), { kind: 'rejected', stream: 'stdout', reason: 'multiple' });
});

test('O7 stdout is judged before stderr', () => {
  assert.deepEqual(countOuterReports('[]', `log\n${pretty()}`), { kind: 'rejected', stream: 'stdout', reason: 'json' });
  assert.deepEqual(countOuterReports(`log\n${pretty()}`, '[]'), { kind: 'rejected', stream: 'stdout', reason: 'embedded' });
});

test('O8 a stream rejection is decided before two whole reports', () => {
  assert.deepEqual(countOuterReports(pretty(), `${pretty()}\nlog`), { kind: 'rejected', stream: 'stderr', reason: 'embedded' });
  assert.deepEqual(countOuterReports(pretty(), '{\nTests: 1 passed, 1 total\n'), { kind: 'rejected', stream: 'stderr', reason: 'cut' });
});

test('O9 raw output on one stream and a report on the other gives the report without judging either', () => {
  assert.deepEqual(countOuterReports(PASS_TAP, pretty(FAILED)), { kind: 'one', stream: 'stderr', report: F });
  assert.deepEqual(countOuterReports(pretty(), FAIL_TAP), { kind: 'one', stream: 'stdout', report: P });
});

test('O10 raw output on both streams is none', () => {
  assert.deepEqual(countOuterReports(PASS_TAP, ''), { kind: 'none' });
  assert.deepEqual(countOuterReports('', FAIL_TAP), { kind: 'none' });
  assert.deepEqual(countOuterReports('', ''), { kind: 'none' });
  assert.deepEqual(countOuterReports('{"numTotalTests":1,"testResults":[]}', 'ok 1 - parses {} correctly\n'), { kind: 'none' });
});

test('O11 the report is returned as decoded', () => {
  const odd = { mode: 'Unit', status: 'PASS', exitCode: 3, stdout: ' x ', stderr: '' };
  assert.deepEqual(countOuterReports('', JSON.stringify(odd)), { kind: 'one', stream: 'stderr', report: odd });
});
