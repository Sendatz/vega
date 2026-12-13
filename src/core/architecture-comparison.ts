import { ratchetFindings, type ArchitectureFinding } from './architecture-ratchet.js';
import type { ArchitectureSnapshotReport } from './architecture-report.js';

export interface ArchitectureAuditResult extends ArchitectureSnapshotReport {
  readonly status: 'pass' | 'fail';
  readonly baseSha: string;
  readonly headSha: string;
  readonly blocking: readonly ArchitectureFinding[];
}

export function compareArchitectureReports(
  baseSha: string,
  headSha: string,
  base: ArchitectureSnapshotReport,
  head: ArchitectureSnapshotReport,
): ArchitectureAuditResult {
  const findings = ratchetFindings(head.findings, base.findings);
  const blocking = findings.filter((finding) => finding.introduced);
  return {
    status: blocking.length === 0 ? 'pass' : 'fail',
    baseSha,
    headSha,
    findings,
    blocking,
    modules: head.modules,
    proposals: head.proposals,
    migrationPreview: head.migrationPreview,
    sourceFiles: head.sourceFiles,
  };
}
