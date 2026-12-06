import type { GateReport } from '../types.js';

export function formatGateReportText(report: GateReport): string {
  const lines = [
    `[svega] ${report.stack} ${report.status.toUpperCase()} (${Math.round(report.totalDurationMs)} ms)`,
    `  Worktree ${report.worktreeRoot}`,
    `  Base ${report.baseSha}`,
  ];
  for (const check of report.checks) {
    lines.push(
      `  ${check.tool} ${check.status.toUpperCase()} (${Math.round(check.durationMs)} ms, ${check.suppressedBaselineCount} suppressed)`,
    );
    if (check.error !== undefined) lines.push(`    ${check.error}`);
    for (const finding of check.blocking) {
      const column = finding.column === undefined ? '' : `:${finding.column}`;
      lines.push(`    ${finding.file}:${finding.line}${column} [${finding.severity} ${finding.ruleId}] ${finding.message}`);
      if (finding.fixHint !== undefined) lines.push(`      ${finding.fixHint}`);
    }
  }
  return lines.join('\n');
}

export function formatGateReportJson(report: GateReport): string {
  return JSON.stringify({ tool: 'svega', ...report }, null, 2);
}
