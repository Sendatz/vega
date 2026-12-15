import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { readMissionTestReport, type MissionTestReading } from './mission-test-report.js';

const root = mkdtempSync(join(tmpdir(), 'svega-mission-read-'));
after(() => rmSync(root, { recursive: true, force: true }));
const workspace = { cwd: root, root };
mkdirSync(join(root, 'checks'));
writeFileSync(join(root, 'checks', 'load'), '');
const elsewhere = join(root, 'elsewhere');
mkdirSync(elsewhere);

const summary = (tests: number, pass: number, fail: number, skipped: number): string =>
  `# tests ${tests}\n# suites 0\n# pass ${pass}\n# fail ${fail}\n# cancelled 0\n# skipped ${skipped}\n# todo 0\n# duration_ms 10.5\n`;
const TAP_PASS = 'TAP version 13\n# Subtest: adds\nok 1 - adds\n  ---\n  duration_ms: 0.5\n  ...\n1..1\n' + summary(1, 1, 0, 0);
const TAP_FAIL = 'TAP version 13\n# Subtest: adds\nnot ok 1 - adds\n  ---\n  duration_ms: 0.5\n  ...\n1..1\n' + summary(1, 0, 1, 0);
const TAP_SKIP = 'TAP version 13\n# Subtest: adds\nok 1 - adds # SKIP\n  ---\n  duration_ms: 0.5\n  ...\n1..1\n' + summary(1, 0, 0, 1);
const TAP_NONE = 'TAP version 13\n1..0\n' + summary(0, 0, 0, 0);
const TAP_LOAD = "TAP version 13\n# Subtest: checks/load\nok 1 - checks/load\n  ---\n  duration_ms: 23.5\n  type: 'test'\n  ...\n1..1\n" + summary(1, 1, 0, 0);
const PASSED = { status: 'success', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 } as const;

function vega(overrides: Record<string, unknown> = {}): string {
  const fields = {
    tool: 'node-test', mode: 'unit', command: 'node --test', durationMs: 1, exitCode: 0, status: 'pass',
    stdout: TAP_PASS, stderr: '', execution: PASSED, ...overrides,
  };
  return JSON.stringify(fields, null, 2) + '\n';
}

const read = (stdout: string, stderr = '', exitCode = 0, expectedMode = 'unit'): MissionTestReading =>
  readMissionTestReport({ stdout, stderr, exitCode, expectedMode, workspace });

const rows: readonly (readonly [string, () => MissionTestReading, MissionTestReading])[] = [
  ['R1 one passing report on stdout whose counts match', () => read(vega()), { kind: 'report', execution: PASSED }],
  ['R2 one passing report on stderr whose counts match', () => read('', vega()), { kind: 'report', execution: PASSED }],
  ['R3 raw passing TAP without a report is classified as before', () => read(TAP_PASS), { kind: 'raw', execution: PASSED }],
  ['R4 raw failing TAP without a report is classified as before', () => read(TAP_FAIL, '', 1),
    { kind: 'raw', execution: { ...PASSED, status: 'failure', passed: 0, failed: 1 } }],
  ['R5 a report on each stream', () => read(vega(), vega()), { kind: 'rejected', reason: 'multiple' }],
  ['R6 a log line before the report', () => read(`npm warn x\n${vega()}`), { kind: 'rejected', reason: 'embedded' }],
  ['R7 a report cut short', () => read(vega().slice(0, 40)), { kind: 'rejected', reason: 'cut' }],
  ['R8 another mode', () => read(vega({ mode: 'integration' })), { kind: 'rejected', reason: 'mode' }],
  ['R9 a mode that differs only in case', () => read(vega({ mode: 'Unit' })), { kind: 'rejected', reason: 'mode' }],
  ['R10 only the report says pass: no test output inside', () => read(vega({ stdout: '' })), { kind: 'rejected', reason: 'not-proven' }],
  ['R11 zero tests inside', () => read(vega({ stdout: TAP_NONE, execution: { ...PASSED, status: 'not-run', total: 0, passed: 0 } })),
    { kind: 'rejected', reason: 'not-proven' }],
  ['R12 every test skipped inside', () => read(vega({ stdout: TAP_SKIP })), { kind: 'rejected', reason: 'not-proven' }],
  ['R13 the presented counts differ from the output', () => read(vega({ execution: { ...PASSED, total: 2, passed: 2 } })),
    { kind: 'rejected', reason: 'counts' }],
  ['R14 a presented count is missing', () => read(vega({ execution: { status: 'success', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0 } })),
    { kind: 'rejected', reason: 'counts' }],
  ['R15 no presented evidence', () => read(vega({ execution: undefined })), { kind: 'rejected', reason: 'no-counts' }],
  ['R16 invalid presented evidence', () => read(vega({ execution: { ...PASSED, status: 'SUCCESS' } })), { kind: 'rejected', reason: 'no-counts' }],
  ['R17 a failing test inside a report that claims pass', () => read(vega({ stdout: TAP_FAIL })), { kind: 'failed', reason: 'inner-failure' }],
  ['R18 a failing test inside is reported before another mode', () => read(vega({ stdout: TAP_FAIL, mode: 'integration' })),
    { kind: 'failed', reason: 'inner-failure' }],
  ['R19 a failing test inside is reported before the counts are compared', () => read(vega({ stdout: TAP_FAIL, execution: { status: 'success' } })),
    { kind: 'failed', reason: 'inner-failure' }],
  ['R20 the outer command failed', () => read(vega(), '', 1), { kind: 'failed', reason: 'outer-exit' }],
  ['R21 the outer exit is checked before the mode', () => read(vega({ mode: 'integration' }), '', 1), { kind: 'failed', reason: 'outer-exit' }],
  ['R22 the report exited non-zero with every test skipped', () => read(vega({ stdout: TAP_SKIP, exitCode: 1 })), { kind: 'failed', reason: 'report-exit' }],
  ['R23 the report status is not pass', () => read(vega({ status: 'fail' })), { kind: 'failed', reason: 'status' }],
  ['R24 not proven is reported before missing counts', () => read(vega({ execution: undefined, stdout: '' })),
    { kind: 'rejected', reason: 'not-proven' }],
  ['R25 the presented status and format are not compared', () => read(vega({ execution: { ...PASSED, status: 'unknown', format: 'node-spec' } })),
    { kind: 'report', execution: PASSED }],
  ['R26 an empty file loaded as a test in the job workspace is not proof', () => read(vega({ stdout: TAP_LOAD })),
    { kind: 'rejected', reason: 'not-proven' }],
  ['R27 the same output is reclassified in the workspace given', () => readMissionTestReport({
    stdout: vega({ stdout: TAP_LOAD }), stderr: '', exitCode: 0, expectedMode: 'unit', workspace: { cwd: elsewhere, root: elsewhere },
  }), { kind: 'report', execution: PASSED }],
  ['R28 passing output inside a report that exited 1 is reclassified with that exit code', () => read(vega({ exitCode: 1 })),
    { kind: 'failed', reason: 'inner-failure' }],
  ['R29 raw passing TAP from an outer command that exited 1 is a failure', () => read(TAP_PASS, '', 1),
    { kind: 'raw', execution: { ...PASSED, status: 'failure' } }],
];

for (const [name, run, expected] of rows) {
  test(name, () => assert.deepEqual(run(), expected));
}

test('R30 a report leaves its mutable input and workspace unchanged', () => {
  const input = { stdout: vega({}), stderr: '', exitCode: 0, expectedMode: 'unit', workspace: { ...workspace } };
  const original = structuredClone(input);
  const directory = input.workspace;
  assert.deepEqual(readMissionTestReport(input), { kind: 'report', execution: PASSED });
  assert.deepEqual(input, original);
  assert.equal(input.workspace, directory);
});
