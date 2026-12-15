import type { TestExecutionEvidence } from '../types.js';
import { checkMissionEnvelope } from './mission-envelope.js';
import { reportedExecution } from './mission-report-evidence.js';
import { countStreamReports, type StreamRejection } from './mission-stream-count.js';
import type { VegaReport } from './mission-stream-shape.js';
import { classifyTestExecution, type TestWorkspace } from './test-evidence.js';

export type OuterStream = 'stdout' | 'stderr';

export type OuterReportCount =
  | { readonly kind: 'none' }
  | { readonly kind: 'one'; readonly stream: OuterStream; readonly report: VegaReport }
  | { readonly kind: 'rejected'; readonly stream: OuterStream | 'both'; readonly reason: StreamRejection };

export function countOuterReports(stdout: string, stderr: string): OuterReportCount {
  const out = countStreamReports(stdout);
  if (out.kind === 'rejected') return { kind: 'rejected', stream: 'stdout', reason: out.reason };
  const err = countStreamReports(stderr);
  if (err.kind === 'rejected') return { kind: 'rejected', stream: 'stderr', reason: err.reason };
  if (out.kind === 'one' && err.kind === 'one') return { kind: 'rejected', stream: 'both', reason: 'multiple' };
  if (out.kind === 'one') return { kind: 'one', stream: 'stdout', report: out.report };
  if (err.kind === 'one') return { kind: 'one', stream: 'stderr', report: err.report };
  return { kind: 'none' };
}

export type MissionTestReading =
  | { readonly kind: 'raw'; readonly execution: TestExecutionEvidence }
  | { readonly kind: 'report'; readonly execution: TestExecutionEvidence }
  | { readonly kind: 'failed'; readonly reason: 'inner-failure' | 'outer-exit' | 'report-exit' | 'status' }
  | { readonly kind: 'rejected'; readonly reason: StreamRejection | 'mode' | 'not-proven' | 'no-counts' | 'counts' };

export interface MissionTestOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly expectedMode: string;
  readonly workspace: TestWorkspace;
}

const COUNT_KEYS = ['total', 'passed', 'failed', 'skipped', 'cancelled'] as const;

export function readMissionTestReport(output: MissionTestOutput): MissionTestReading {
  const { stdout, stderr, exitCode, expectedMode, workspace } = output;
  const outer = countOuterReports(stdout, stderr);
  if (outer.kind === 'rejected') return { kind: 'rejected', reason: outer.reason };
  if (outer.kind === 'none') {
    return { kind: 'raw', execution: classifyTestExecution({ stdout, stderr, exitCode, workspace }) };
  }

  const { report, stream } = outer;
  const inner = classifyTestExecution({
    stdout: report.stdout,
    stderr: report.stderr,
    exitCode: report.exitCode,
    workspace,
  });
  if (inner.status === 'failure') return { kind: 'failed', reason: 'inner-failure' };

  const envelope = checkMissionEnvelope(report, expectedMode, exitCode);
  if (!envelope.ok) {
    if (envelope.reason === 'mode') return { kind: 'rejected', reason: 'mode' };
    return { kind: 'failed', reason: envelope.reason };
  }
  if (inner.status !== 'success') return { kind: 'rejected', reason: 'not-proven' };

  const presented = reportedExecution(output[stream]);
  if (presented.kind !== 'evidence') return { kind: 'rejected', reason: 'no-counts' };
  if (COUNT_KEYS.some((key) => presented.execution[key] !== inner[key])) {
    return { kind: 'rejected', reason: 'counts' };
  }
  return { kind: 'report', execution: inner };
}
