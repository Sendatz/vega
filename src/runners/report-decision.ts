import type { TestExecutionEvidence, TestExecutionFormat } from '../types.js';
import type { CompleteCounts } from './report-counts.js';

export interface ExecutionReport {
  readonly format: TestExecutionFormat;
  readonly counts: CompleteCounts;
  readonly positiveProof: boolean;
  readonly splitOnly?: true;
}

export interface ParsedReports {
  readonly reports: readonly ExecutionReport[];
  readonly malformed: boolean;
}

function sameCounts(left: CompleteCounts, right: CompleteCounts): boolean {
  return left.total === right.total && left.passed === right.passed && left.failed === right.failed
    && left.skipped === right.skipped && left.cancelled === right.cancelled;
}

function dedupeReports(reports: readonly ExecutionReport[]): readonly ExecutionReport[] {
  const unique = new Map<string, ExecutionReport>();
  for (const report of reports) {
    const { total, passed, failed, skipped, cancelled } = report.counts;
    const key = JSON.stringify([report.format, total, passed, failed, skipped, cancelled]);
    const existing = unique.get(key);
    if (existing === undefined) unique.set(key, report);
    else if (report.positiveProof && !existing.positiveProof) unique.set(key, { ...existing, positiveProof: true });
  }
  return [...unique.values()];
}

function statusOf(counts: CompleteCounts): TestExecutionEvidence['status'] {
  if (counts.failed > 0 || counts.cancelled > 0) return 'failure';
  if (counts.passed > 0) return 'success';
  if (counts.skipped > 0) return 'skipped';
  return 'not-run';
}

function evidenceWithCounts(
  counts: CompleteCounts,
  status: TestExecutionEvidence['status'],
  format: TestExecutionFormat | undefined,
): TestExecutionEvidence {
  return {
    status,
    ...(format === undefined ? {} : { format }),
    total: counts.total,
    passed: counts.passed,
    failed: counts.failed,
    skipped: counts.skipped,
    cancelled: counts.cancelled,
  };
}

function fallbackEvidence(exitCode: number): TestExecutionEvidence {
  return { status: exitCode === 0 ? 'unknown' : 'failure' };
}

function consensus(reports: readonly ExecutionReport[]): {
  readonly counts: CompleteCounts;
  readonly format?: TestExecutionFormat;
  readonly positiveProof: boolean;
} | undefined {
  const [first, ...rest] = reports;
  if (first === undefined || !rest.every((report) => sameCounts(report.counts, first.counts))) return undefined;
  const format = rest.every((report) => report.format === first.format) ? first.format : undefined;
  return {
    counts: first.counts,
    ...(format === undefined ? {} : { format }),
    positiveProof: reports.some((report) => report.positiveProof),
  };
}

export function decideTestExecution(
  exitCode: number,
  stdout: ParsedReports,
  stderr: ParsedReports,
): TestExecutionEvidence {
  const reports = dedupeReports([...stdout.reports, ...stderr.reports]);
  const malformed = stdout.malformed || stderr.malformed;
  const hasFailure = reports.some((report) => report.counts.failed > 0 || report.counts.cancelled > 0);
  if (hasFailure) {
    if (reports.length === 1) {
      const [report] = reports;
      if (report !== undefined) return evidenceWithCounts(report.counts, 'failure', report.format);
    }
    return { status: 'failure' };
  }
  if (malformed || reports.length === 0) return fallbackEvidence(exitCode);
  const agreed = consensus(reports);
  if (agreed === undefined) return fallbackEvidence(exitCode);
  const base = statusOf(agreed.counts);
  const status = exitCode !== 0 && base === 'success'
    ? 'failure'
    : base === 'success' && !agreed.positiveProof ? 'unknown' : base;
  return evidenceWithCounts(agreed.counts, status, agreed.format);
}
