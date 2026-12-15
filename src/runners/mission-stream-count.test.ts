import assert from 'node:assert/strict';
import test from 'node:test';
import { countStreamReports } from './mission-stream-count.js';

const TAIL = '1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 43.4\n';
const tap = (title: string, extra = '') =>
  `TAP version 13\n# Subtest: ${title}\nok 1 - ${title}\n  ---\n  duration_ms: 0.46\n  type: 'test'\n  ...\n${extra}${TAIL}`;
const FAIL_TAP = 'TAP version 13\n# Subtest: simple\nnot ok 1 - simple\n1..1\n# tests 1\n# pass 0\n# fail 1\n';

// Key order of `svega test --mode unit --json` from the TS/JS runner today: the nested execution object is last.
const full = (overrides: Record<string, unknown> = {}) => ({
  tool: 'node-test', mode: 'unit', command: 'node --test', durationMs: 1, exitCode: 0, status: 'pass',
  stdout: tap('simple'), stderr: '', execution: { status: 'success', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 },
  ...overrides,
});
const FAILED = { status: 'fail', exitCode: 1, stdout: FAIL_TAP, execution: { status: 'failure' } };
const pretty = (overrides: Record<string, unknown> = {}) => JSON.stringify(full(overrides), null, 2);
const line = (overrides: Record<string, unknown> = {}) => JSON.stringify(full(overrides));
const decoded = (overrides: Record<string, unknown> = {}) => {
  const { mode, status, exitCode, stdout, stderr } = full(overrides);
  return { mode, status, exitCode, stdout, stderr };
};
const one = (overrides: Record<string, unknown> = {}) => ({ kind: 'one', report: decoded(overrides) });
const rejected = (reason: string) => ({ kind: 'rejected', reason });

test('S1 a whole pretty report is one report', () => {
  assert.deepEqual(countStreamReports(pretty()), one());
  assert.deepEqual(countStreamReports(pretty(FAILED)), one(FAILED));
});

test('S2 a whole one-line report is one report', () => {
  assert.deepEqual(countStreamReports(line()), one());
});

test('S3 padding and CRLF around a whole report are accepted', () => {
  assert.deepEqual(countStreamReports(`  \n${pretty()}\n\n`), one());
  assert.deepEqual(countStreamReports(pretty().replaceAll('\n', '\r\n')), one());
});

test('S4 the report is returned as decoded: no trimming, case folding or defaults', () => {
  const odd = { mode: 'Unit', status: 'PASS', exitCode: 3, stdout: '  ok {}\n', stderr: ' e ' };
  assert.deepEqual(countStreamReports(JSON.stringify(odd)), { kind: 'one', report: odd });
});

test('S5 arrays and other JSON values are rejected as json', () => {
  for (const text of ['[]', '[1]', '{}', '{"a":1}', '42', 'null', `[${line()}]`]) {
    assert.deepEqual(countStreamReports(text), rejected('json'), text);
  }
});

test('S6 a pretty array holding a report is json, not embedded', () => {
  assert.deepEqual(countStreamReports(JSON.stringify([full()], null, 2)), rejected('json'));
});

test('S7 two reports are multiple, identical ones included', () => {
  assert.deepEqual(countStreamReports(`${pretty()}\n${pretty()}`), rejected('multiple'));
  assert.deepEqual(countStreamReports(`${line()}\n${line(FAILED)}`), rejected('multiple'));
});

test('S8 multiple is decided before embedded', () => {
  assert.deepEqual(countStreamReports(`log\n${pretty()}\n${pretty(FAILED)}`), rejected('multiple'));
});

test('S9 a report after a log line is embedded', () => {
  assert.deepEqual(countStreamReports(`npm warn x\n${pretty(FAILED)}`), rejected('embedded'));
});

test('S10 a report followed by text is embedded', () => {
  assert.deepEqual(countStreamReports(`${pretty()}\ndone`), rejected('embedded'));
});

test('S11 a report after a prefix on the same line is embedded', () => {
  assert.deepEqual(countStreamReports(`runner: ${line(FAILED)}`), rejected('embedded'));
  assert.deepEqual(countStreamReports(`a\n[stderr]   ${line()}\nb`), rejected('embedded'));
});

test('S12 a TAP diagnostic holding a whole report is embedded', () => {
  assert.deepEqual(countStreamReports(tap('returns', `# ${line()}\n`)), rejected('embedded'));
});

test('S13 the same-line check runs before the cut checks', () => {
  assert.deepEqual(countStreamReports(`{\nrunner: ${line()}`), rejected('embedded'));
});

test('S14 text that begins like JSON but does not parse is cut', () => {
  assert.deepEqual(countStreamReports(pretty().slice(0, -2)), rejected('cut'));
  assert.deepEqual(countStreamReports('['), rejected('cut'));
  assert.deepEqual(countStreamReports(`${line()}${line()}`), rejected('cut'));
  assert.deepEqual(countStreamReports('{\nTests: 1 passed, 1 total\n'), rejected('cut'));
});

test('S15 a { line with no later } line at the same indentation is cut', () => {
  assert.deepEqual(countStreamReports(`log\n${pretty().slice(0, -2)}`), rejected('cut'));
  assert.deepEqual(countStreamReports('warn\n{'), rejected('cut'));
  assert.deepEqual(countStreamReports('warn\n  {\n}\n'), rejected('cut'));
  assert.deepEqual(countStreamReports('x\n{\n}\n{\n'), rejected('cut'));
});

test('S16 a closed { line is not cut, CRLF included', () => {
  assert.deepEqual(countStreamReports('x\n}\n{\n}\n'), { kind: 'none' });
  assert.deepEqual(countStreamReports('x\r\n  {\r\n    a: 1\r\n  }\r\n'), { kind: 'none' });
});

test('S17 real Node TAP with {}, [] and [1] in titles is none', () => {
  for (const title of ['parses {} correctly', 'handles []', 'input [1]']) {
    assert.deepEqual(countStreamReports(tap(title)), { kind: 'none' }, title);
  }
});

test('S18 real Node TAP with a JSON diagnostic is none', () => {
  assert.deepEqual(countStreamReports(tap('returns', '# {"ok":true}\n')), { kind: 'none' });
});

test('S19 framework JSON and a Jest console object are none', () => {
  assert.deepEqual(countStreamReports('{"numTotalTests":1,"testResults":[]}'), { kind: 'none' });
  const jest = 'PASS ./a.test.js\n  console.log\n    {\n      a: 1\n    }\n\nTests:       1 passed, 1 total\n';
  assert.deepEqual(countStreamReports(jest), { kind: 'none' });
});

test('S20 empty and blank text and failing raw TAP are none', () => {
  assert.deepEqual(countStreamReports(''), { kind: 'none' });
  assert.deepEqual(countStreamReports('  \n'), { kind: 'none' });
  assert.deepEqual(countStreamReports(FAIL_TAP), { kind: 'none' });
});
