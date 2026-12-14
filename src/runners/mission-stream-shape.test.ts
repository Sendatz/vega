import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyStream } from './mission-stream-shape.js';

// Captured svega test --json reports with the scratch directory replaced by /work/.
const passReport = String.raw`{
  "tool": "generic-test",
  "mode": "unit",
  "command": "npm test",
  "durationMs": 184.54220899999999,
  "exitCode": 0,
  "status": "pass",
  "stdout": "\n> t@1.0.0 test\n> node --test\n\nTAP version 13\n# Subtest: {}\nok 1 - {}\n  ---\n  duration_ms: 0.277708\n  type: 'test'\n  ...\n# Subtest: []\nok 2 - []\n  ---\n  duration_ms: 0.037708\n  type: 'test'\n  ...\n# Subtest: [1]\nok 3 - [1]\n  ---\n  duration_ms: 0.029333\n  type: 'test'\n  ...\n# Subtest: {\nok 4 - {\n  ---\n  duration_ms: 0.027292\n  type: 'test'\n  ...\n# Subtest: parses {\"a\nok 5 - parses {\"a\n  ---\n  duration_ms: 0.030458\n  type: 'test'\n  ...\n# {\"mode\":\"unit\",\"status\":\"fail\",\"exitCode\":1}\n# {\n#   \"items\": [\n#     {},\n#     [\n#       1\n#     ]\n#   ]\n# }\n# { sum: 3, nested: { a: [ 1, [Object] ] } }\n# {\"x\":[1,2]}\n# Subtest: logs json\nok 6 - logs json\n  ---\n  duration_ms: 0.571416\n  type: 'test'\n  ...\n1..6\n# tests 6\n# suites 0\n# pass 6\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 31.764083\n",
  "stderr": ""
}`;
const failReport = String.raw`{
  "tool": "generic-test",
  "mode": "unit",
  "command": "npm test",
  "durationMs": 189.22945800000002,
  "exitCode": 1,
  "status": "fail",
  "stdout": "\n> t@1.0.0 test\n> node --test\n\nTAP version 13\n# Subtest: adds\nnot ok 1 - adds\n  ---\n  duration_ms: 0.837542\n  type: 'test'\n  location: '/work/repo-fail/a.test.cjs:3:1'\n  failureType: 'testCodeFailure'\n  error: |-\n    Expected values to be strictly deep-equal:\n    + actual - expected\n    \n      {\n        a: [\n          1,\n          {\n    +       b: 2\n    -       b: 3\n          }\n        ]\n      }\n    \n  code: 'ERR_ASSERTION'\n  name: 'AssertionError'\n  expected:\n    a:\n      0: 1\n      1:\n        b: 3\n  actual:\n    a:\n      0: 1\n      1:\n        b: 2\n  operator: 'deepStrictEqual'\n  stack: |-\n    TestContext.<anonymous> (/work/repo-fail/a.test.cjs:3:29)\n    Test.runInAsyncScope (node:async_hooks:214:14)\n    Test.run (node:internal/test_runner/test:1047:25)\n    Test.start (node:internal/test_runner/test:944:17)\n    startSubtestAfterBootstrap (node:internal/test_runner/harness:296:17)\n  ...\n# {\"mode\":\"unit\",\"status\":\"fail\",\"exitCode\":1}\n# {\n#   \"items\": [\n#     {},\n#     [\n#       1\n#     ]\n#   ]\n# }\n# { sum: 3, nested: { a: [ 1, [Object] ] } }\n# {\"x\":[1,2]}\n# Subtest: logs json\nok 2 - logs json\n  ---\n  duration_ms: 0.58325\n  type: 'test'\n  ...\n1..2\n# tests 2\n# suites 0\n# pass 1\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 35.552041\n",
  "stderr": ""
}`;
// Captured Node 22 node --test output.
const nodeTap = String.raw`TAP version 13
# Subtest: {}
ok 1 - {}
  ---
  duration_ms: 0.244375
  type: 'test'
  ...
# Subtest: []
ok 2 - []
  ---
  duration_ms: 0.038083
  type: 'test'
  ...
# Subtest: [1]
ok 3 - [1]
  ---
  duration_ms: 0.028584
  type: 'test'
  ...
# Subtest: diagnostic
ok 4 - diagnostic
  ---
  duration_ms: 0.0355
  type: 'test'
  ...
# {"mode":"unit","status":"pass","exitCode":0,"stdout":"","stderr":""}
1..4
# tests 4
# suites 0
# pass 4
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 29.512042`;
const nodeSpec = String.raw`✔ {} (0.2655ms)
✔ [] (0.039625ms)
✔ [1] (0.029625ms)
✔ diagnostic (0.0355ms)
ℹ {"mode":"unit","status":"pass","exitCode":0,"stdout":"","stderr":""}
ℹ tests 4
ℹ suites 0
ℹ pass 4
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 29.89`;

function oneLine(text: string): string {
  return JSON.stringify(JSON.parse(text));
}

function crlf(text: string): string {
  return text.replaceAll('\n', '\r\n');
}

function cut(text: string, percent: number): string {
  return text.slice(0, Math.floor((text.length * percent) / 100));
}

function withoutField(text: string, field: string): string {
  const { [field]: _removed, ...rest } = JSON.parse(text);
  return JSON.stringify(rest);
}

const passWithStringExitCode = JSON.stringify({ ...JSON.parse(passReport), exitCode: '0' });
const jest = JSON.stringify({ numTotalTests: 1, numFailedTests: 0, success: true, testResults: [{ name: 'a.test.js', status: 'passed' }] });
const jestWithStringResults = JSON.stringify({ numTotalTests: 1, testResults: 'a.test.js' });
const megabyte = 1024 * 1024;

const rows: readonly (readonly [string, string, string])[] = [
  ['empty string', '', 'empty'],
  ['whitespace only', ' \t\r\n  \n', 'empty'],
  ['passing report pretty', passReport, 'vega-report'],
  ['failing report pretty', failReport, 'vega-report'],
  ['passing report one line', oneLine(passReport), 'vega-report'],
  ['failing report one line', oneLine(failReport), 'vega-report'],
  ['passing report CRLF', crlf(passReport), 'vega-report'],
  ['failing report CRLF', crlf(failReport), 'vega-report'],
  ['text before report', `starting\n${passReport}`, 'text'],
  ['text after report', `${failReport}\ndone`, 'text'],
  ['report cut at 1 percent', cut(passReport, 1), 'text'],
  ['report cut at 50 percent', cut(passReport, 50), 'text'],
  ['report cut at 99 percent', cut(failReport, 99), 'text'],
  ['report concatenated twice', `${passReport}\n${passReport}`, 'text'],
  ['array holding a report', `[${passReport}]`, 'json'],
  ['empty object', '{}', 'json'],
  ['null', 'null', 'json'],
  ['zero', '0', 'json'],
  ['the string pass', '"pass"', 'json'],
  ['report with string exitCode', passWithStringExitCode, 'json'],
  ['report without stderr', withoutField(failReport, 'stderr'), 'json'],
  ['Jest-style JSON', jest, 'framework-json'],
  ['Jest-style JSON with string testResults', jestWithStringResults, 'json'],
  ['Node 22 TAP output', nodeTap, 'text'],
  ['Node 22 spec output', nodeSpec, 'text'],
  ['one megabyte of [', '['.repeat(megabyte), 'text'],
  ['one megabyte of {', '{'.repeat(megabyte), 'text'],
];

for (const [name, input, kind] of rows) {
  test(`classifies ${name} as ${kind}`, () => {
    assert.equal(classifyStream(input).kind, kind);
  });
}

test('carries exactly the five report fields with status passed through unchanged', () => {
  for (const [text, status, exitCode] of [[passReport, 'pass', 0], [failReport, 'fail', 1]] as const) {
    const { stdout } = JSON.parse(text);
    for (const input of [text, oneLine(text), crlf(text)]) {
      assert.deepEqual(classifyStream(input), {
        kind: 'vega-report',
        report: { mode: 'unit', status, exitCode, stdout, stderr: '' },
      });
    }
  }
});
