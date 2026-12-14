import type { TestExecutionEvidence } from '../types.js';
import { workspaceFiles, type TestWorkspace, type NamesFile } from './report-files.js';
export type { TestWorkspace } from './report-files.js';
import { splitReportLines } from './report-lines.js';
import { parseNodeReports } from './node-reports.js';
import { parseFrameworkReports } from './framework-reports.js';
import { decideTestExecution, type ParsedReports } from './report-decision.js';
type ReportLines = ReturnType<typeof splitReportLines>;
export interface TestExecutionInput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly startupFailure?: string;
  readonly workspace?: TestWorkspace;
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

export function classifyTestExecution(input: TestExecutionInput): TestExecutionEvidence {
  if (input.startupFailure !== undefined) return { status: 'not-run' };
  const namesFile = workspaceFiles(input.workspace);
  const stdout = parseStream(input.stdout, namesFile);
  const stderr = parseStream(input.stderr, namesFile);
  return decideTestExecution(input.exitCode, stdout, stderr);
}
