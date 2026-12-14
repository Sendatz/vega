import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestExecutionFormat } from '../types.js';
import { parseFrameworkReports } from './framework-reports.js';
import { decideTestExecution, type ExecutionReport, type ParsedReports } from './report-decision.js';

function report(
  format: TestExecutionFormat,
  total: number,
  passed: number,
  failed: number,
  skipped: number,
  cancelled: number,
): ExecutionReport {
  return { format, counts: { total, passed, failed, skipped, cancelled }, positiveProof: true };
}

function assertParses(rows: readonly (readonly [string, ExecutionReport])[]): void {
  for (const [line, expected] of rows) {
    assert.deepEqual(parseFrameworkReports(`${line}\n`), { reports: [expected], malformed: false }, line);
  }
}

function assertAll(lines: readonly string[], expected: ParsedReports): void {
  for (const line of lines) {
    assert.deepEqual(parseFrameworkReports(`${line}\n`), expected, line);
  }
}

test('reads passing, failing, and skipped Jest and Vitest summaries', () => {
  assertParses([
    ['Tests:       1 passed, 1 total', report('jest', 1, 1, 0, 0, 0)],
    ['Tests:       1 skipped, 1 total', report('jest', 1, 0, 0, 1, 0)],
    ['Tests:       1 failed, 1 passed, 2 total', report('jest', 2, 1, 1, 0, 0)],
    ['      Tests  1 passed (1)', report('vitest', 1, 1, 0, 0, 0)],
    ['      Tests  1 skipped (1)', report('vitest', 1, 0, 0, 1, 0)],
    ['      Tests  1 failed | 1 passed (2)', report('vitest', 2, 1, 1, 0, 0)],
  ]);
});

test('counts todo tests as skipped and keeps cancelled tests separate', () => {
  assertParses([
    ['Tests:       1 skipped, 2 todo, 3 passed, 6 total', report('jest', 6, 3, 0, 3, 0)],
    ['      Tests  1 passed | 1 skipped | 2 todo (4)', report('vitest', 4, 1, 0, 3, 0)],
    ['Tests:       1 cancelled, 1 passed, 2 total', report('jest', 2, 1, 0, 0, 1)],
    ['      Tests  2 cancelled (2)', report('vitest', 2, 0, 0, 0, 2)],
  ]);
});

test('reads zero-test summaries that state a zero count', () => {
  assertParses([
    ['Tests:       0 total', report('jest', 0, 0, 0, 0, 0)],
    ['      Tests  0 passed (0)', report('vitest', 0, 0, 0, 0, 0)],
  ]);
  assertAll(['      Tests  (0)'], { reports: [], malformed: true });
  assertAll(['      Tests  no tests'], { reports: [], malformed: false });
});

test('flags incomplete, contradictory, or unsupported summaries as malformed', () => {
  assertAll([
    'Tests:       1 passed',
    'Tests:       2 passed, 1 total',
    'Tests:       1 passed, 1 passed, 2 total',
    'Tests:       1 passed, 1 total, 1 total',
    'Tests:       1 passed, 1 total, 1 flaky',
    '      Tests  1 passed',
    '      Tests  1 passed | 1 skipped (1)',
    '      Tests  1 passed | 1 passed (2)',
    '      Tests  1 passed | 1 total (1)',
    '      Tests  1 flaky | 1 passed (2)',
    'Tests:       9007199254740993 passed, 9007199254740993 total',
    '      Tests  9007199254740993 passed (9007199254740993)',
    '      Tests  1 passed (9007199254740993)',
  ], { reports: [], malformed: true });
});

test('keeps every report in order and still flags a malformed neighbour', () => {
  const output = [
    'Tests:       1 passed, 1 total',
    '      Tests  1 failed (1)',
    'Tests:       1 passed',
    'Tests:       1 passed, 1 total',
  ].join('\r\n');
  assert.deepEqual(parseFrameworkReports(output), {
    reports: [
      report('jest', 1, 1, 0, 0, 0),
      report('vitest', 1, 0, 1, 0, 0),
      report('jest', 1, 1, 0, 0, 0),
    ],
    malformed: true,
  });
});

test('ignores prose and neighbouring summary lines', () => {
  assertAll([
    '',
    'Test Suites: 1 passed, 1 total',
    ' Test Files  1 passed (1)',
    'Snapshots:   0 total',
    'ran Tests: 1 passed, 1 total',
    'Tests: see the log',
    'Testsuite 1 passed',
  ], { reports: [], malformed: false });
});

const passingJest = 'Tests:       1 passed, 1 total';
const passingVitest = '      Tests  1 passed (1)';
const incompleteLines = [
  'Tests: failed',
  'Tests: passed',
  'Tests: skipped',
  'Tests: todo',
  'Tests: cancelled',
  'Tests: total',
  'Tests: failed, passed, total',
  '      Tests  failed',
  '      Tests  failed | passed',
  '      Tests  failed, see the log.',
];

function decide(stdout: string, stderr: string) {
  return decideTestExecution(0, parseFrameworkReports(stdout), parseFrameworkReports(stderr)).status;
}

test('flags digit-free summaries that name an outcome as malformed', () => {
  assertAll(incompleteLines, { reports: [], malformed: true });
});

test('never proves success when a digit-free outcome sits next to a pass', () => {
  for (const line of incompleteLines) {
    for (const passing of [passingJest, passingVitest]) {
      assert.equal(decide(passing, line), 'unknown', line);
      assert.equal(decide(line, passing), 'unknown', line);
      assert.equal(decide(`${passing}\n${line}\n`, ''), 'unknown', line);
      assert.equal(decide(`${line}\n${passing}\n`, ''), 'unknown', line);
    }
  }
});

test('keeps a counted failure ahead of a digit-free outcome', () => {
  for (const failing of ['Tests:       1 failed, 1 total', '      Tests  1 failed (1)']) {
    assert.equal(decide(failing, 'Tests: failed'), 'failure', failing);
    assert.equal(decide('Tests: passed', failing), 'failure', failing);
  }
});

test('leaves prose without a standalone outcome neutral next to a pass', () => {
  const prose = [
    'Tests: see the log',
    'Tests: see failed-tests.log',
    'Tests: unpassed',
    '      Tests  no tests',
    'the Tests: failed',
    'Test Suites: failed',
  ];
  assertAll(prose, { reports: [], malformed: false });
  for (const line of prose) {
    assert.equal(decide(passingJest, line), 'success', line);
  }
});

function bothFormats(bodies: readonly string[]): string[] {
  return bodies.flatMap((body) => [`Tests: ${body}`, `      Tests  ${body}`]);
}

function layouts(passing: string, line: string): [stdout: string, stderr: string][] {
  return [
    [passing, line],
    [line, passing],
    [`${passing}\n${line}\n`, ''],
    [`${line}\n${passing}\n`, ''],
    ['', `${passing}\r\n${line}`],
    ['', `${line}\n${passing}`],
  ];
}

test('keeps first words that only resemble an outcome neutral next to a pass', () => {
  const neighbours = bothFormats([
    'see the log for total runtime',
    'see todo.md',
    'see failed.log',
    'use the total runtime for sharding',
    'failed.log',
    'failed-tests.log has the details',
    'failed_tests.txt',
    'failed/output.txt',
    'todo.md lists the gaps',
    'total.json',
    'passed:results',
    'total runtime is in the log',
    'todo list lives in the tracker',
    'failedTests.log',
    'no tests, failed.log',
  ]);
  assertAll(neighbours, { reports: [], malformed: false });
  for (const line of neighbours) {
    for (const passing of [passingJest, passingVitest]) {
      for (const [stdout, stderr] of layouts(passing, line)) assert.equal(decide(stdout, stderr), 'success', line);
    }
  }
});

test('flags a leading incomplete status before a boundary or status phrase', () => {
  const statuses = bothFormats([
    'failed',
    '(failed)',
    'failed!',
    'failed.',
    'failed. See the log',
    'failed: see the log',
    'failed; see the log',
    'failed,see the log',
    'failed|passed',
    'failed - see the log',
    'failed (see failed.log)',
    'failed to run',
    'cancelled due to a timeout',
    'skipped because the setup threw',
  ]);
  assertAll(statuses, { reports: [], malformed: true });
  for (const line of statuses) {
    for (const passing of [passingJest, passingVitest]) {
      for (const [stdout, stderr] of layouts(passing, line)) assert.equal(decide(stdout, stderr), 'unknown', line);
    }
  }
});

test('flags a leading result verb whatever the rest of the sentence says', () => {
  const statuses = bothFormats([
    'failed while running',
    'failed to build',
    'cancelled by user',
    'passed with warnings',
    'skipped on this platform',
  ]);
  assertAll(statuses, { reports: [], malformed: true });
  for (const line of statuses) {
    for (const passing of [passingJest, passingVitest]) {
      for (const [stdout, stderr] of layouts(passing, line)) assert.equal(decide(stdout, stderr), 'unknown', line);
    }
  }
});
