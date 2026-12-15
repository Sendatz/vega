import assert from 'node:assert/strict';
import test from 'node:test';
import { reportedExecution, type ReportedExecution } from './mission-report-evidence.js';

const SUCCESS = { status: 'success', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 } as const;

// The key order `svega test --mode unit --json` prints for the TS/JS runner today.
function report(execution?: unknown): string {
  const fields: Record<string, unknown> = {
    tool: 'node-test', mode: 'unit', command: 'node --test', durationMs: 1, exitCode: 0, status: 'pass', stdout: 'ok 1 - a\n', stderr: '',
  };
  return JSON.stringify(execution === undefined ? fields : { ...fields, execution }, null, 2) + '\n';
}

const rows: readonly (readonly [string, string, ReportedExecution])[] = [
  ['E1 a pretty report with full evidence', report(SUCCESS), { kind: 'evidence', execution: SUCCESS }],
  ['E2 a one-line report with full evidence', JSON.stringify({ mode: 'unit', execution: SUCCESS }), { kind: 'evidence', execution: SUCCESS }],
  ['E3 a report without an execution key', report(), { kind: 'missing' }],
  ['E4 execution null', report(null), { kind: 'invalid' }],
  ['E5 execution as an array', report([SUCCESS]), { kind: 'invalid' }],
  ['E6 a status in another case', report({ ...SUCCESS, status: 'Success' }), { kind: 'invalid' }],
  ['E7 an unknown status', report({ ...SUCCESS, status: 'passed' }), { kind: 'invalid' }],
  ['E8 a missing status', report({ total: 1 }), { kind: 'invalid' }],
  ['E9 a format in another case', report({ ...SUCCESS, format: 'TAP' }), { kind: 'invalid' }],
  ['E10 an unknown format', report({ ...SUCCESS, format: 'junit' }), { kind: 'invalid' }],
  ['E11 a negative count', report({ ...SUCCESS, failed: -1 }), { kind: 'invalid' }],
  ['E12 a fractional count', report({ ...SUCCESS, passed: 1.5 }), { kind: 'invalid' }],
  ['E13 a count given as text', report({ ...SUCCESS, total: '1' }), { kind: 'invalid' }],
  ['E14 a null count', report({ ...SUCCESS, skipped: null }), { kind: 'invalid' }],
  ['E15 a count above the safe integer range', report({ ...SUCCESS, total: 2 ** 53 }), { kind: 'invalid' }],
  ['E16 status only, no format and no counts', report({ status: 'unknown' }), { kind: 'evidence', execution: { status: 'unknown' } }],
  ['E17 some counts absent', report({ status: 'not-run', total: 0 }), { kind: 'evidence', execution: { status: 'not-run', total: 0 } }],
  ['E18 extra fields are dropped', report({ ...SUCCESS, durationMs: 3, note: 'x' }), { kind: 'evidence', execution: SUCCESS }],
  ['E19 not JSON', 'npm warn x\n' + report(SUCCESS), { kind: 'invalid' }],
  ['E20 empty text', '', { kind: 'invalid' }],
  ['E21 a JSON array', JSON.stringify([{ execution: SUCCESS }]), { kind: 'invalid' }],
  ['E22 zero counts are kept', report({ status: 'not-run', format: 'tap', total: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0 }),
    { kind: 'evidence', execution: { status: 'not-run', format: 'tap', total: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0 } }],
];

for (const [name, text, expected] of rows) {
  test(name, () => assert.deepEqual(reportedExecution(text), expected));
}

test('E23 the evidence keys come in a fixed order whatever the report order', () => {
  const result = reportedExecution(report({ cancelled: 0, skipped: 0, failed: 0, passed: 1, total: 1, format: 'tap', status: 'success' }));
  assert.equal(result.kind, 'evidence');
  if (result.kind !== 'evidence') return;
  assert.deepEqual(Object.keys(result.execution), ['status', 'format', 'total', 'passed', 'failed', 'skipped', 'cancelled']);
});
