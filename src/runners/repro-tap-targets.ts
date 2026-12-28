import type { TestExecutionEvidence } from '../types.js';
import { tapPassingPoint } from './report-points.js';
import { splitReportLines } from './report-lines.js';
import { isFileFallbackName, namesReportedFile, type NamesFile } from './report-files.js';

interface Point {
  readonly name: string;
  readonly status: 'pass' | 'fail' | 'skip' | 'todo';
}

interface Counts {
  readonly tests: number;
  readonly pass: number;
  readonly fail: number;
  readonly cancelled: number;
  readonly skipped: number;
  readonly todo: number;
}

function positiveInteger(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

const MAX_PID = 2_147_483_647;
const MOCK_TIMERS_WARNING = /^# \(node:([1-9]\d*)\) ExperimentalWarning: The MockTimers API is an experimental feature and might change at any time$/;
const TRACE_WARNINGS_HINT = '# (Use `node --trace-warnings ...` to show where the warning was created)';

function startsWithMockTimersWarning(lines: readonly string[]): boolean {
  const pid = positiveInteger(MOCK_TIMERS_WARNING.exec(lines[1] ?? '')?.[1]);
  return pid !== undefined && pid <= MAX_PID && lines[2] === TRACE_WARNINGS_HINT;
}

function validNodeLabel(name: string): boolean {
  for (let index = 0; index < name.length; index += 1) {
    const character = name[index];
    if (character === '#') return false;
    if (character !== '\\') continue;
    const escaped = name[index + 1];
    if (escaped === undefined || !/[\\#bfnrtv]/.test(escaped)) return false;
    index += 1;
  }
  return true;
}

const STRUCTURAL_TEXT = /^(?:(?:subtest|tests|suites|pass|fail|cancelled|skip|skipped|todo|duration_ms|(?:not\s+)?ok|tap\s+version)\b|bail\s+out!|\d+\.\.\d+)/i;

function isOrdinaryDiagnostic(line: string | undefined): boolean {
  if (line === undefined || !line.startsWith('# ') || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(line)) return false;
  const text = line.slice(2).trim();
  return text !== '' && validNodeLabel(text) && !STRUCTURAL_TEXT.test(text);
}

function fileLookupName(name: string): string {
  return name.replace(/\\([\\#])/g, '$1');
}

function executionMatches(execution: TestExecutionEvidence, counts: Counts): boolean {
  return execution.format === 'tap'
    && (execution.status === 'success' || execution.status === 'failure')
    && execution.total === counts.tests
    && execution.passed === counts.pass
    && execution.failed === counts.fail
    && execution.cancelled === counts.cancelled
    && execution.skipped === counts.skipped + counts.todo
    && counts.cancelled === 0
    && (execution.status === 'failure' ? counts.fail > 0 : counts.fail === 0);
}

function diagnostics(lines: readonly string[], start: number): { readonly end: number; readonly values: ReadonlyMap<string, string> } | undefined {
  if (lines[start] !== '  ---') return undefined;
  const values = new Map<string, string>();
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === '  ...') return { end: index + 1, values };
    const field = /^  ([a-zA-Z][a-zA-Z0-9_]*):(?: (.*))?$/.exec(line ?? '');
    if (field === null) {
      if (line !== '' && !/^ *$/.test(line ?? '') && !/^ {4,}\S/.test(line ?? '')) return undefined;
      continue;
    }
    const key = field[1];
    const value = field[2];
    if (key === undefined || values.has(key)) return undefined;
    values.set(key, value ?? '');
  }
  return undefined;
}

function point(lines: readonly string[], index: number, expectedNumber: number, namesFile: NamesFile): { readonly point: Point; readonly next: number } | undefined {
  const subtest = /^# Subtest: (.+)$/.exec(lines[index] ?? '');
  const record = /^(not )?ok (\d+) - (.+?)(?: # (SKIP|TODO)(?: .*)?)?$/.exec(lines[index + 1] ?? '');
  if (subtest === null || record === null) return undefined;
  const name = subtest[1];
  const number = positiveInteger(record[2]);
  const pointName = record[3];
  const directive = record[4]?.toUpperCase();
  const failed = record[1] === 'not ';
  if (name === undefined || name.trim() === '' || /[\r\n]/.test(name) || !validNodeLabel(name)
    || pointName !== name || number !== expectedNumber || failed && directive !== undefined
    || record[2] !== String(number)) return undefined;
  const block = diagnostics(lines, index + 2);
  if (block === undefined || block.values.get('type') !== "'test'") return undefined;
  const code = block.values.get('code');
  const errorName = block.values.get('name');
  const failureType = block.values.get('failureType');
  const assertionFailure = failed && failureType === "'testCodeFailure'"
    && code === "'ERR_ASSERTION'" && errorName === "'AssertionError'";
  if (failed && !assertionFailure) return undefined;
  if (!failed && (failureType !== undefined || code !== undefined || errorName !== undefined)) return undefined;
  const passingPoint = tapPassingPoint(lines, index + 1, namesFile);
  const status = failed ? 'fail' : directive === 'SKIP' ? 'skip' : directive === 'TODO' ? 'todo' : 'pass';
  if (isFileFallbackName(name) || namesReportedFile(namesFile, fileLookupName(name))) return undefined;
  if (status === 'pass' && passingPoint !== 'test') return undefined;
  if (status !== 'fail' && status !== 'pass' && passingPoint !== undefined && passingPoint !== 'test') return undefined;
  return { point: { name, status }, next: block.end };
}

function completeTapPoints(output: string, execution: TestExecutionEvidence, namesFile: NamesFile): readonly Point[] | undefined {
  const { lines } = splitReportLines(output);
  if (lines[0] !== 'TAP version 13') return undefined;
  const points: Point[] = [];
  const names = new Set<string>();
  let index = startsWithMockTimersWarning(lines) ? 3 : 1;
  while (lines[index]?.startsWith('# Subtest: ')) {
    const parsed = point(lines, index, points.length + 1, namesFile);
    if (parsed === undefined || names.has(parsed.point.name)) return undefined;
    names.add(parsed.point.name);
    points.push(parsed.point);
    index = parsed.next;
    while (isOrdinaryDiagnostic(lines[index])) index += 1;
  }
  const plan = /^1\.\.(\d+)$/.exec(lines[index] ?? '');
  if (plan === null || positiveInteger(plan[1]) !== points.length || plan[1] !== String(points.length)) return undefined;
  index += 1;
  const counts: { -readonly [Key in keyof Counts]?: number } = {};
  for (const key of ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo'] as const) {
    const match = new RegExp(`^# ${key} (\\d+)$`).exec(lines[index] ?? '');
    if (match === null) return undefined;
    const value = Number(match[1]);
    if (!Number.isSafeInteger(value)) return undefined;
    if (key !== 'suites') counts[key] = value;
    else if (value !== 0) return undefined;
    index += 1;
  }
  if (!/^# duration_ms (?:0|[1-9]\d*)(?:\.\d+)?$/.test(lines[index] ?? '')
    || index !== lines.length - 2 || lines[lines.length - 1] !== '') return undefined;
  const summary = counts as Counts;
  if (summary.tests !== points.length
    || summary.pass !== points.filter(({ status }) => status === 'pass').length
    || summary.fail !== points.filter(({ status }) => status === 'fail').length
    || summary.skipped !== points.filter(({ status }) => status === 'skip').length
    || summary.todo !== points.filter(({ status }) => status === 'todo').length
    || summary.cancelled !== 0
    || !executionMatches(execution, summary)) return undefined;
  return points;
}

export function nodeReproTapTargets(
  output: string,
  execution: TestExecutionEvidence,
  namesFile: NamesFile,
): readonly string[] | undefined {
  const points = completeTapPoints(output, execution, namesFile);
  if (points === undefined) return undefined;
  const result = points.filter(({ status }) => status === (execution.status === 'failure' ? 'fail' : 'pass'));
  if (result.length === 0) return undefined;
  return result.map(({ name }) => name);
}

const AMBIGUOUS_NAME_CHARACTER = /[\\\x00-\x1f\x7f-\x9f\u2028\u2029\ufffd]/;

function isFixedPoint({ name, status }: Point): boolean {
  return (status === 'pass' || status === 'fail') && name === name.trim() && !AMBIGUOUS_NAME_CHARACTER.test(name);
}

export function fixedTapInventory(
  output: string,
  execution: TestExecutionEvidence,
  namesFile: NamesFile,
  exitCode: number | null,
): { readonly names: readonly string[]; readonly failed: readonly string[] } | undefined {
  const agrees = execution.status === 'success' && exitCode === 0 || execution.status === 'failure' && exitCode === 1;
  if (!agrees) return undefined;
  const points = completeTapPoints(output, execution, namesFile);
  if (points === undefined || !points.every(isFixedPoint)) return undefined;
  return {
    names: points.map(({ name }) => name),
    failed: points.filter(({ status }) => status === 'fail').map(({ name }) => name),
  };
}
