import type { TestExecutionEvidence } from '../types.js';
import { workspaceFiles, type TestWorkspace, type NamesFile } from './report-files.js';
export type { TestWorkspace } from './report-files.js';
import { splitReportLines } from './report-lines.js';
import { parseNodeReports } from './node-reports.js';
import { parseFrameworkReports } from './framework-reports.js';
import { decideTestExecution, type ParsedReports } from './report-decision.js';
import { selectedSpecFile } from './direct-node-spec.js';
type ReportLines = ReturnType<typeof splitReportLines>;
export interface TestExecutionInput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly startupFailure?: string;
  readonly workspace?: TestWorkspace;
  readonly nodeSpecFiles?: readonly string[];
}
function stripAnsi(value: string): string {
  return value.replace(/\x1b\[[0-9;]*m/g, '');
}
function parseOutput(output: string, source: ReportLines, namesFile: NamesFile): ParsedReports {
  const node = parseNodeReports(output, source, namesFile);
  const framework = parseFrameworkReports(output);
  return { reports: [...node.reports, ...framework.reports], malformed: node.malformed || framework.malformed };
}

function parseStream(output: string, namesFile: NamesFile): ParsedReports {
  const source = splitReportLines(output);
  return parseOutput(source.lines.map(stripAnsi).join('\n'), source, namesFile);
}

const SPEC_TIME = String.raw`(?:0|[1-9]\d{0,15})(?:\.\d{1,16})?`;
const SPEC_TITLE = String.raw`(?!\s)[^\x00-\x1f\x7f-\x9f\\/\u2028\u2029▶✖﹣✔ℹ#]+`;
const SPEC_POINT = new RegExp(String.raw`^✔ ${SPEC_TITLE} \(${SPEC_TIME}ms\)$`);
const COLORED_POINT = new RegExp(String.raw`^\x1b\[32m✔ ${SPEC_TITLE} \x1b\[90m\(${SPEC_TIME}ms\)\x1b\[39m\x1b\[39m$`);
const SPEC_DURATION = new RegExp(`^ℹ duration_ms ${SPEC_TIME}$`);
const COLORED_DURATION = new RegExp(String.raw`^\x1b\[34mℹ duration_ms ${SPEC_TIME}\x1b\[39m$`);

function hasClearSpecBoundaries(parsed: ParsedReports, raw: string): boolean {
  const lines = raw.split(/\r?\n/);
  let index = 0;
  for (const { splitOnly, counts: { total } } of parsed.reports) {
    if (!splitOnly) return false;
    let plainPoints = 0;
    let coloredPoints = 0;
    while (index < lines.length) {
      const line = lines[index] ?? '';
      if (SPEC_POINT.test(line)) plainPoints += 1;
      else if (COLORED_POINT.test(line)) coloredPoints += 1;
      else break;
      index += 1;
    }
    const colored = lines[index]?.startsWith('\x1b[34m');
    if ((colored ? coloredPoints : plainPoints) < total) return false;
    const summary = [`tests ${total}`, 'suites 0', `pass ${total}`, 'fail 0', 'cancelled 0', 'skipped 0', 'todo 0'];
    for (const count of summary) {
      if (lines[index++] !== (colored ? `\x1b[34mℹ ${count}\x1b[39m` : `ℹ ${count}`)) return false;
    }
    if (!(colored ? COLORED_DURATION : SPEC_DURATION).test(lines[index++] ?? '')) return false;
  }
  return index === lines.length - 1 && lines[index] === '';
}

export function classifyTestExecution(input: TestExecutionInput): TestExecutionEvidence {
  if (input.startupFailure !== undefined) return { status: 'not-run' };
  const namesFile = workspaceFiles(input.workspace, { immutableSnapshot: true });
  const selected = selectedSpecFile(input, namesFile);
  const namesStdoutFile: NamesFile = selected === undefined ? namesFile : (name, whenExhausted) =>
    (!name.includes('\n') || name === selected) && namesFile(name, whenExhausted);
  const stdout = parseStream(input.stdout, namesStdoutFile);
  const stderr = parseStream(input.stderr, namesFile);
  const result = decideTestExecution(input.exitCode, stdout, stderr);
  if (result.status !== 'unknown' || !result.passed || input.exitCode !== 0) return result;
  if (!hasClearSpecBoundaries(stdout, input.stdout) || !hasClearSpecBoundaries(stderr, input.stderr)
    || !namesFile.noMultilineChildren()) return result;
  const resolveSplitLoads = (parsed: ParsedReports): ParsedReports => ({
    ...parsed,
    reports: parsed.reports.map((report) => ({ ...report, positiveProof: true })),
  });
  return decideTestExecution(input.exitCode, resolveSplitLoads(stdout), resolveSplitLoads(stderr));
}
