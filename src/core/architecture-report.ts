import type { ArchitectureModuleSummary } from './architecture-module-summary.js';
import type { ArchitectureFinding } from './architecture-ratchet.js';
import type { ArchitectureProposal } from './architecture-state.js';

export interface MigrationEdit {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly start: number;
  readonly end: number;
  readonly oldText: string;
  readonly newText: string;
}

export interface ArchitectureSnapshotReport {
  readonly findings: readonly ArchitectureFinding[];
  readonly proposals: readonly ArchitectureProposal[];
  readonly modules: readonly ArchitectureModuleSummary[];
  readonly migrationPreview: readonly MigrationEdit[];
  readonly sourceFiles: number;
}

type ArchitectureReportInput = Omit<ArchitectureSnapshotReport, 'findings'> & {
  readonly findings: readonly Omit<ArchitectureFinding, 'introduced'>[];
};

type Location = Pick<MigrationEdit, 'file' | 'line' | 'column'>;

function compareLocations(a: Location, b: Location): number {
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  return a.line - b.line || a.column - b.column;
}

export function buildArchitectureReport(input: ArchitectureReportInput): ArchitectureSnapshotReport {
  return {
    findings: [...input.findings].sort(compareLocations).map((finding) => ({ ...finding, introduced: true })),
    proposals: [...input.proposals].sort(compareLocations),
    modules: input.modules,
    migrationPreview: [...input.migrationPreview].sort(compareLocations),
    sourceFiles: input.sourceFiles,
  };
}
