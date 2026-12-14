import assert from 'node:assert/strict';
import test from 'node:test';
import { checkMissionEnvelope, type MissionEnvelopeCheck } from './mission-envelope.js';
import type { VegaReport } from './mission-stream-shape.js';

const pass: VegaReport = { mode: 'unit', status: 'pass', exitCode: 0, stdout: 'OUT', stderr: 'ERR' };
const rows: readonly (readonly [string, VegaReport, string, number, MissionEnvelopeCheck])[] = [
  ['E1 everything matches', pass, 'unit', 0, { ok: true, stdout: 'OUT', stderr: 'ERR' }],
  ['E2 outer exit 1', pass, 'unit', 1, { ok: false, reason: 'outer-exit' }],
  ['E3 report exit 1', { ...pass, exitCode: 1 }, 'unit', 0, { ok: false, reason: 'report-exit' }],
  ['E4 other mode', { ...pass, mode: 'e2e' }, 'unit', 0, { ok: false, reason: 'mode' }],
  ['E5 status fail', { ...pass, status: 'fail' }, 'unit', 0, { ok: false, reason: 'status' }],
  ['E6 status error', { ...pass, status: 'error' }, 'unit', 0, { ok: false, reason: 'status' }],
  ['E7 status PASS in capitals', { ...pass, status: 'PASS' }, 'unit', 0, { ok: false, reason: 'status' }],
  ['E8 mode differs only in case', { ...pass, mode: 'Unit' }, 'unit', 0, { ok: false, reason: 'mode' }],
  ['E9 outer exit -1', pass, 'unit', -1, { ok: false, reason: 'outer-exit' }],
  ['E10 outer exit is checked first', { mode: 'x', status: 'fail', exitCode: 2, stdout: '', stderr: '' }, 'unit', 3, { ok: false, reason: 'outer-exit' }],
  ['E11 report exit before mode', { ...pass, exitCode: 1, mode: 'x' }, 'unit', 0, { ok: false, reason: 'report-exit' }],
  ['E12 mode before status', { ...pass, mode: 'x', status: 'fail' }, 'unit', 0, { ok: false, reason: 'mode' }],
  ['E13 empty streams are returned unchanged', { ...pass, stdout: '', stderr: '' }, 'unit', 0, { ok: true, stdout: '', stderr: '' }],
  ['E14 empty expected mode matches an empty mode', { ...pass, mode: '' }, '', 0, { ok: true, stdout: 'OUT', stderr: 'ERR' }],
  ['E15 report exit -1', { ...pass, exitCode: -1 }, 'unit', 0, { ok: false, reason: 'report-exit' }],
  ['E16 mode with trailing space', { ...pass, mode: 'unit ' }, 'unit', 0, { ok: false, reason: 'mode' }],
  ['E17 status with leading space', { ...pass, status: ' pass' }, 'unit', 0, { ok: false, reason: 'status' }],
  ['E18 stream whitespace kept', { ...pass, stdout: ' OUT\n', stderr: '\tERR ' }, 'unit', 0, { ok: true, stdout: ' OUT\n', stderr: '\tERR ' }],
];
for (const [name, report, mode, exitCode, expected] of rows) {
  test(name, () => assert.deepEqual(checkMissionEnvelope(report, mode, exitCode), expected));
}
