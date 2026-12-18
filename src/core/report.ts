import type { FormalModelGateOutcome, GateReport, ReadinessReport, TestBudgetGateOutcome } from '../types.js';
import { formatReadinessLevelLabel } from './readiness.js';

const uiFilePattern = /\.(?:css|scss|sass|less|html|htm|tsx|jsx|vue|svelte)$/i;

export function uiChangeAdvisories(changedFiles: readonly string[]): readonly string[] {
  const uiFiles = changedFiles.filter((file) => uiFilePattern.test(file));
  if (uiFiles.length === 0) return [];
  const shown = uiFiles.slice(0, 3);
  const extra = uiFiles.length - shown.length;
  const summary = extra > 0 ? `${shown.join(', ')}, and ${extra} more` : shown.join(', ');
  return [`UI files changed (${summary}); run svega test-ui to capture visual evidence`];
}

export function formatUngatedList(commands: readonly { readonly command: string }[]): string {
  const shown = commands.slice(0, 5).map(({ command }) => command);
  const extra = commands.length - shown.length;
  return extra > 0 ? `${shown.join(', ')}, and ${extra} more` : shown.join(', ');
}

function formatModelOutcomeLine(model: FormalModelGateOutcome): string {
  const parts = [
    `solver=${model.solverStatus}`,
    ...(model.mutantStatus === 'not-run' ? [] : [`mutant=${model.mutantStatus}`]),
    ...(model.witnessStatus === 'not-run' ? [] : [`witness=${model.witnessStatus}`]),
    `sync=${model.driftStatus}`,
  ];
  const meta = [
    ...(model.invariant === undefined ? [] : [`invariant=${model.invariant}`]),
    ...(model.bounds === undefined ? [] : [`max-steps=${model.bounds}`]),
  ];
  const label = model.blocking ? 'BLOCK' : model.solverStatus === 'pass' && model.driftStatus === 'current' ? 'PASS' : 'WARN';
  const metaSuffix = meta.length > 0 ? ` [${meta.join(', ')}]` : '';
  return `  model:${model.id} (${model.policy}) ${label} (${Math.round(model.durationMs)} ms) — ${parts.join(', ')}${metaSuffix}`;
}

function formatTestBudgetOutcomeLine(outcome: TestBudgetGateOutcome): string {
  const label = outcome.decision.kind === 'pass'
    ? `PASS (${outcome.decision.coverage})`
    : outcome.decision.kind === 'violation'
      ? 'FAIL'
      : 'INCOMPLETE';
  return `  test-budget:${outcome.mode} (adapter=${outcome.adapter}) ${label} (${Math.round(outcome.durationMs)} ms) — units=${outcome.headUnits} (base=${outcome.baseUnits}), bytes=${outcome.headSourceBytes}`;
}

export function formatGateReportText(
  report: GateReport,
  readiness?: ReadinessReport,
  advisories: readonly string[] = [],
): string {
  const setupLine = readiness === undefined
    ? undefined
    : `  Check setup  ${formatReadinessLevelLabel(readiness.level)} (${readiness.level === 'built-in-only'
      ? (readiness.gaps[0]?.why ?? 'no rule set defines a check or test for this repository')
      : `${readiness.gate.effective.length} configured checks`})`;
  const hasModelWarnings = (report.modelWarnings?.length ?? 0) > 0;
  const headerStatus = report.status === 'pass' && hasModelWarnings
    ? 'PASS (with model warnings)'
    : report.status.toUpperCase();
  const lines = [
    `[svega] ${report.stack} ${headerStatus} (${Math.round(report.totalDurationMs)} ms)`,
    ...(setupLine === undefined ? [] : [setupLine]),
    `  Worktree ${report.worktreeRoot}`,
    `  Base ${report.baseSha}`,
  ];
  for (const check of report.checks) {
    if (check.status === 'skip' && check.skip !== undefined) {
      lines.push(`  ${check.tool} SKIP — ${check.skip.reason}`);
      continue;
    }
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
  for (const model of report.models ?? []) {
    lines.push(formatModelOutcomeLine(model));
    if (model.detail !== undefined && model.detail.trim() !== '') {
      for (const detailLine of model.detail.split('\n')) {
        lines.push(`    ${detailLine}`);
      }
    }
    if (model.driftedFiles !== undefined && model.driftedFiles.length > 0) {
      lines.push(`    Drifted files: ${model.driftedFiles.join(', ')}`);
    }
  }
  for (const warning of report.modelWarnings ?? []) {
    lines.push(`  Model warning: ${warning}`);
  }
  for (const outcome of report.testBudget ?? []) {
    lines.push(formatTestBudgetOutcomeLine(outcome));
  }
  if (readiness !== undefined && readiness.gate.ungated.length > 0) {
    lines.push(`  Not gated: ${formatUngatedList(readiness.gate.ungated)}`);
  }
  for (const advisory of advisories) {
    lines.push(`  Advisory: ${advisory}`);
  }
  if (readiness?.next !== undefined && (readiness.level === 'built-in-only' || readiness.gaps[0]?.id === 'checks-untrusted')) {
    lines.push(`  Next: ${readiness.next}`);
  }
  return lines.join('\n');
}

export function formatGateReportJson(report: GateReport): string {
  return JSON.stringify({ tool: 'svega', ...report }, null, 2);
}
