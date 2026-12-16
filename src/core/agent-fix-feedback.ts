import type { GateFinding, GateReport, WorkEvent } from '../types.js';
import { parseCorrectionTrailers } from './correction-evidence.js';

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

export function repeatedReviewAdvice(events: readonly WorkEvent[]): {
  readonly invariant: string;
  readonly counterexample: string;
  readonly proposal: string;
} | undefined {
  const verdicts = events.flatMap((event, index) => event.cause === 'verdict' ? [{ event, index }] : []);
  const latestPair = verdicts.slice(-2);
  const first = latestPair[0];
  const second = latestPair[1];
  if (first === undefined || second === undefined) return undefined;
  if (events.some((event, index) => index !== events.findIndex((candidate) => sameEventIdentity(event, candidate)))) return undefined;
  if (events.at(-1)?.to === 'stopped' || events.at(-1)?.to === 'merged') return undefined;
  if (!isReviewFailure(first.event) || !isReviewFailure(second.event)) return undefined;
  if (!events.slice(first.index + 1, second.index).some((event) =>
    event.cause === 'gate' && event.from === 'in-progress' && event.to === 'checks-passed')) {
    return undefined;
  }
  const firstFields = parseReviewNote(first.event.note);
  const secondFields = parseReviewNote(second.event.note);
  if (firstFields === undefined || secondFields === undefined) return undefined;
  const invariant = firstFields.invariant;
  if (invariant === undefined || invariant !== secondFields.invariant || firstFields.feature !== secondFields.feature) return undefined;
  const repro = secondFields.repro ?? firstFields.repro;
  return {
    invariant,
    counterexample: repro ?? `Capture the violating case for ${invariant}.`,
    proposal: `Make ${invariant} impossible through an API or type boundary, and keep a failing counterexample as a regression test.`,
  };
}

function isReviewFailure(event: WorkEvent): boolean {
  return event.from === 'checks-passed' && event.to === 'in-progress' && event.cause === 'verdict';
}

function sameEventIdentity(left: WorkEvent, right: WorkEvent): boolean {
  return left.at === right.at
    && left.from === right.from
    && left.to === right.to
    && left.note === right.note;
}

function parseReviewNote(note: string | undefined): ReturnType<typeof parseCorrectionTrailers> | undefined {
  if (note === undefined) return undefined;
  const counts = new Map<string, number>();
  for (const line of note.split(/\r?\n/)) {
    const key = /^(Invariant|Feature|Repro):[ \t]*(.*?)\s*$/i.exec(line)?.[1]?.toLowerCase();
    if (key !== undefined) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (counts.get('invariant') !== 1 || (counts.get('feature') ?? 0) > 1 || (counts.get('repro') ?? 0) > 1) {
    return undefined;
  }
  const fields = parseCorrectionTrailers(note);
  if (fields.invariant === undefined || ((counts.get('feature') ?? 0) > 0 && fields.feature === undefined)) return undefined;
  return fields;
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
