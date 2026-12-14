import type { VegaReport } from './mission-stream-shape.js';

export type MissionEnvelopeCheck =
  | { readonly ok: true; readonly stdout: string; readonly stderr: string }
  | { readonly ok: false; readonly reason: 'outer-exit' | 'report-exit' | 'mode' | 'status' };

export function checkMissionEnvelope(report: VegaReport, expectedMode: string, outerExitCode: number): MissionEnvelopeCheck {
  if (outerExitCode !== 0) return { ok: false, reason: 'outer-exit' };
  if (report.exitCode !== 0) return { ok: false, reason: 'report-exit' };
  if (report.mode !== expectedMode) return { ok: false, reason: 'mode' };
  if (report.status !== 'pass') return { ok: false, reason: 'status' };
  return { ok: true, stdout: report.stdout, stderr: report.stderr };
}
