import assert from 'node:assert/strict';
import test from 'node:test';
import { findVegaReports } from './mission-embedded-report.js';
import type { VegaReport } from './mission-stream-shape.js';

// The key order `svega test --mode unit --json` prints for the TS/JS runner today: the nested execution object is last.
function fields(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tool: 'node-test', mode: 'unit', command: 'node --test', durationMs: 1, exitCode: 0, status: 'pass',
    stdout: 'ok 1 - a\n', stderr: '',
    execution: { status: 'success', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 }, ...overrides,
  };
}
const pretty = (overrides: Record<string, unknown> = {}) => JSON.stringify(fields(overrides), null, 2);
const failed = { status: 'fail', exitCode: 1, execution: { status: 'failure' } };
const P: VegaReport = { mode: 'unit', status: 'pass', exitCode: 0, stdout: 'ok 1 - a\n', stderr: '' };
const F: VegaReport = { ...P, status: 'fail', exitCode: 1 };
const flat = '"mode": "unit", "status": "pass", "exitCode": 0, "stdout": "ok 1 - a\\n", "stderr": ""';

test('N1 a log line then a report with a nested object', () => {
  assert.deepEqual(findVegaReports(`npm warn x\n${pretty()}`), [P]);
});

test('N2 a nested failing report then a log line', () => {
  assert.deepEqual(findVegaReports(`${pretty(failed)}\ndone`), [F]);
});

test('N3 two nested reports keep their order', () => {
  assert.deepEqual(findVegaReports(`${pretty()}\n${pretty(failed)}`), [P, F]);
});

test('N4 a nested report inside a pretty array', () => {
  assert.deepEqual(findVegaReports(`x\n${JSON.stringify([fields()], null, 2)}`), [P]);
});

test('N5 a closing line at another indentation does not close the block', () => {
  assert.deepEqual(findVegaReports(`x\n{\n${flat}\n  }`), []);
  assert.deepEqual(findVegaReports(`x\n  {\n${flat}\n}`), []);
});

test('N6 a closing line at the same indentation closes the block', () => {
  assert.deepEqual(findVegaReports(`x\n  {\n${flat}\n  }`), [P]);
  assert.deepEqual(findVegaReports(`x\n\t{\n${flat}\n\t}\ny`), [P]);
});

test('N7 tabs and spaces are not treated as equal', () => {
  assert.deepEqual(findVegaReports(`x\n\t{\n${flat}\n  }`), []);
  assert.deepEqual(findVegaReports(`x\n {\n${flat}\n\t}`), []);
});

test('N8 CRLF around a nested report after a log line', () => {
  assert.deepEqual(findVegaReports(`log\r\n${pretty().replaceAll('\n', '\r\n')}`), [P]);
});

test('N9 a whole nested report is still returned once', () => {
  assert.deepEqual(findVegaReports(pretty()), [P]);
});

test('N10 an opener whose only closer is nested deeper finds nothing', () => {
  assert.deepEqual(findVegaReports(`x\n{\n  "a": {\n  }\n`), []);
});

test('N12 a nested object that is not last was already found and still is', () => {
  const { execution, ...rest } = fields();
  const middle = JSON.stringify({ execution, ...rest }, null, 2);
  assert.deepEqual(findVegaReports(`x\n${middle}`), [P]);
});

test('N11 a nested report cut before its last line finds nothing', () => {
  assert.deepEqual(findVegaReports(`x\n${pretty().slice(0, -2)}`), []);
});

const mixed = { mode: 'Unit', status: 'PASS', stdout: 'OK 1 - A\n', stderr: 'Warn X' };
const M: VegaReport = { mode: 'Unit', status: 'PASS', exitCode: 0, stdout: 'OK 1 - A\n', stderr: 'Warn X' };

test('N13 a nested report after a log line keeps the case of its string fields', () => {
  assert.deepEqual(findVegaReports(`npm warn x\n${pretty(mixed)}`), [M]);
});

test('N14 a whole nested report keeps the case of its string fields', () => {
  assert.deepEqual(findVegaReports(pretty(mixed)), [M]);
});

test('N15 a one-line report after a log line keeps the case of its string fields', () => {
  assert.deepEqual(findVegaReports(`log\n${JSON.stringify(fields(mixed))}`), [M]);
});
