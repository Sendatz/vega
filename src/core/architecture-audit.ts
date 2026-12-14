import { collectSnapshotFacts } from './architecture-facts.js';
import { summarizeModules } from './architecture-module-summary.js';
import type { ArchitecturePolicy } from './architecture-policy.js';
import { collectArchitectureProposals } from './architecture-proposals.js';
import { buildArchitectureReport, type ArchitectureSnapshotReport } from './architecture-report.js';
import { detectViolations } from './architecture-violations.js';

export function analyzeArchitectureSnapshot(
  sources: ReadonlyMap<string, string>,
  policy: ArchitecturePolicy,
): ArchitectureSnapshotReport {
  const facts = collectSnapshotFacts(sources);
  const { findings, edits } = detectViolations(policy, facts);
  return buildArchitectureReport({
    findings,
    proposals: collectArchitectureProposals(facts),
    modules: summarizeModules(policy, facts),
    migrationPreview: edits,
    sourceFiles: facts.size,
  });
}
