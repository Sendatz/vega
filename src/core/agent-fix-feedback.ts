import type { GateFinding, GateReport } from '../types.js';

const defaultMaxFindings = 25;

export interface AgentFixFinding {
  readonly line: number;
  readonly column?: number;
  readonly ruleId: string;
  readonly tool: string;
  readonly message: string;
  readonly fixHint?: string;
}

export interface AgentFixFile {
  readonly file: string;
  readonly findings: readonly AgentFixFinding[];
}

export interface AgentFixFeedback {
  readonly status: 'pass' | 'fail';
  readonly totalFindings: number;
  readonly shownFindings: number;
  readonly truncated: boolean;
  readonly files: readonly AgentFixFile[];
  readonly prompt: string;
}

export function formatAgentFixFeedback(
  report: Pick<GateReport, 'status' | 'checks'>,
  options: { readonly maxFindings?: number } = {},
): AgentFixFeedback {
  const maxFindings = options.maxFindings ?? defaultMaxFindings;
  if (!Number.isSafeInteger(maxFindings) || maxFindings < 1) {
    throw new RangeError(`maxFindings must be a positive safe integer, got ${maxFindings}`);
  }
  const unique = deduplicate(report.checks.flatMap((check) => check.blocking)).sort(compareFindings);
  const shown = unique.slice(0, maxFindings);
  const files = groupByFile(shown);
  const status = report.status === 'pass' ? 'pass' : 'fail';
  return {
    status,
    totalFindings: unique.length,
    shownFindings: shown.length,
    truncated: unique.length > shown.length,
    files,
    prompt: renderPrompt(status, files, shown.length, unique.length),
  };
}

function deduplicate(findings: readonly GateFinding[]): GateFinding[] {
  const byIdentity = new Map(findings.map((finding) => [
    JSON.stringify([finding.file, finding.line, finding.column ?? -1, finding.ruleId, finding.tool, finding.message]),
    finding,
  ]));
  return [...byIdentity.values()];
}

function compareFindings(left: GateFinding, right: GateFinding): number {
  return compareText(left.file, right.file)
    || left.line - right.line
    || (left.column ?? -1) - (right.column ?? -1)
    || compareText(left.ruleId, right.ruleId)
    || compareText(left.tool, right.tool)
    || compareText(left.message, right.message);
}

function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function groupByFile(findings: readonly GateFinding[]): readonly AgentFixFile[] {
  const groups = new Map<string, AgentFixFinding[]>();
  for (const { file, line, column, ruleId, tool, message, fixHint } of findings) {
    const group = groups.get(file) ?? [];
    group.push({
      line,
      ...(column === undefined ? {} : { column }),
      ruleId,
      tool,
      message,
      ...(fixHint === undefined ? {} : { fixHint }),
    });
    groups.set(file, group);
  }
  return Array.from(groups, ([file, grouped]) => ({ file, findings: grouped }));
}

function renderPrompt(
  status: AgentFixFeedback['status'],
  files: readonly AgentFixFile[],
  shown: number,
  total: number,
): string {
  if (total === 0) {
    return status === 'pass'
      ? 'All checks passed.'
      : 'Checks failed without structured line findings. Inspect the raw check output.';
  }
  const count = shown < total ? `${shown} of ${total}` : `${total}`;
  return [
    `Fix ${count} ${total === 1 ? 'finding' : 'findings'}:`,
    ...files.flatMap(({ file, findings }) => [file, ...findings.map(renderFinding)]),
  ].join('\n');
}

function renderFinding({ line, column, ruleId, tool, message, fixHint }: AgentFixFinding): string {
  const position = column === undefined ? `${line}` : `${line}:${column}`;
  const hint = fixHint === undefined ? '' : ` Hint: ${singleLine(fixHint)}`;
  return `  ${position} [${tool} ${ruleId}] ${singleLine(message)}${hint}`;
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
