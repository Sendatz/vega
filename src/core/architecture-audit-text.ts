import type { ArchitectureAuditResult } from './architecture-comparison.js';

export function formatArchitectureAuditText(report: ArchitectureAuditResult): string {
  const lines = [
    `Architecture audit: ${report.status} (${report.blocking.length} blocking, ${report.findings.length - report.blocking.length} grandfathered)`,
    'Modules:',
  ];
  for (const m of report.modules) {
    const deps = m.dependsOn.length === 0 ? 'none' : m.dependsOn.join(', ');
    lines.push(`  ${m.id} (${m.root}): ${m.files} files, depends on ${deps}`);
  }
  lines.push('Findings:');
  for (const f of report.findings) {
    lines.push(
      `  ${f.introduced ? 'blocking' : 'grandfathered'} ${f.ruleId} ${f.file}:${f.line}:${f.column}`,
      `    ${f.message}`,
      `    Fix: ${f.fixHint}`,
    );
  }
  lines.push('Proposals (advisory):');
  for (const p of report.proposals) {
    lines.push(
      `  ${p.kind} ${p.file}:${p.line}:${p.column}`,
      `    ${p.message}`,
      `    Suggestion: ${p.suggestion}`,
    );
  }
  return lines.join('\n');
}
