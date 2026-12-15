import assert from 'node:assert/strict';
import test from 'node:test';
import { findVegaReports } from './mission-embedded-report.js';
import type { VegaReport } from './mission-stream-shape.js';

function pretty(fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    tool: 'generic-test', mode: 'unit', command: 'npm test', durationMs: 1, exitCode: 0, status: 'pass',
    stdout: 'ok 1 - a\n', stderr: '', ...fields,
  }, null, 2);
}
function oneLine(fields: Record<string, unknown> = {}): string {
  return JSON.stringify(JSON.parse(pretty(fields)));
}
const failed = { status: 'fail', exitCode: 1 };
const P: VegaReport = { mode: 'unit', status: 'pass', exitCode: 0, stdout: 'ok 1 - a\n', stderr: '' };
const F: VegaReport = { ...P, status: 'fail', exitCode: 1 };
const nodeTap = 'TAP version 13\n# Subtest: {}\nok 1 - {}\n# {"mode":"unit","status":"pass","exitCode":0,"stdout":"","stderr":""}\n1..1\n# tests 1\n# pass 1\n';

const rows: readonly (readonly [string, string, readonly VegaReport[]])[] = [
  ['R1 empty text', '', []],
  ['R2 whole pretty report is returned once', pretty(), [P]],
  ['R3 whole one-line report', oneLine(), [P]],
  ['R4 whole report with surrounding blanks', `   ${pretty()}\n\n`, [P]],
  ['R5 log line then a pretty failing report', `npm warn x\n${pretty(failed)}`, [F]],
  ['R6 pretty failing report then a log line', `${pretty(failed)}\ndone`, [F]],
  ['R7 one-line failing report between log lines', `a\n${oneLine(failed)}\nb`, [F]],
  ['R8 CRLF line endings', `log\r\n${pretty().replaceAll('\n', '\r\n')}`, [P]],
  ['R9 two pretty reports in order', `${pretty()}\n${pretty(failed)}`, [P, F]],
  ['R10 a stray { line before a report', `{\nlog\n${pretty(failed)}`, [F]],
  ['R11 a stray } line after a report', `${pretty()}\n}`, [P]],
  ['R12 Node TAP with a JSON diagnostic', nodeTap, []],
  ['R13 one-line JSON without report fields', 'x\n{"a":1}\ny', []],
  ['R14 indented one-line report', `x\n  ${oneLine()}\ny`, [P]],
  ['R15 pretty report with a string exit code', `x\n${pretty({ exitCode: '0' })}`, []],
  ['R16 truncated pretty report', `x\n${pretty().slice(0, -2)}`, []],
  ['R17 bare {} line', 'x\n{}\ny', []],
  ['R18 pretty JSON without report fields', 'x\n{\n  "a": 1\n}\n', []],
  ['R19 Jest JSON line', `x\n${JSON.stringify({ numTotalTests: 1, testResults: [] })}`, []],
  ['R20 pretty report inside a pretty array', `x\n${JSON.stringify([JSON.parse(pretty())], null, 2)}`, [P]],
  ['R21 compact report split after commas', oneLine().replaceAll(',"', ',\n"'), [P]],
  ['R24 the same report twice is returned twice', `${pretty()}\nlog\n${pretty()}`, [P, P]],
  ['R25 one-line report inside an open block', `log\n{\n${oneLine(failed)}\n}`, [F]],
  ['R26 closing brace with no open block', '{"mode":"unit","status":"pass",\n"exitCode":0,"stdout":"ok 1 - a\\n","stderr":""\n}\nlog', []],
];
for (const [name, text, expected] of rows) {
  test(name, () => assert.deepEqual(findVegaReports(text), expected));
}

function timed(text: string): number {
  const start = performance.now();
  assert.deepEqual(findVegaReports(text), []);
  return performance.now() - start;
}

test('R22 50000 { lines then 50000 } lines take under one second', () => {
  assert.ok(timed('{\n'.repeat(50_000) + '}\n'.repeat(50_000)) < 1000);
});

test('R23 one { line then 50000 } lines take under one second', () => {
  assert.ok(timed('{\n' + '}\n'.repeat(50_000)) < 1000);
});
