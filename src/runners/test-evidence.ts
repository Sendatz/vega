import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { TestExecutionEvidence, TestExecutionFormat } from '../types.js';

export interface TestExecutionInput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly startupFailure?: string;
  readonly workspace?: TestWorkspace;
}

export interface TestWorkspace {
  readonly cwd: string;
  readonly root: string;
}

type NamesFile = (name: string, whenExhausted?: boolean) => boolean;

const MAX_FILE_PROBES = 256;
const MAX_SYMLINK_HOPS = 8;
const MAX_SPLIT_NAME_LENGTH = 4096;
const MAX_SPLIT_CROSSING_PROBES = 32;
const SPEC_POINT_LINE = /^\s*[▶✔✖﹣] /;

interface CompleteCounts {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly cancelled: number;
}

interface ExecutionReport {
  readonly format: TestExecutionFormat;
  readonly counts: CompleteCounts;
  readonly positiveProof: boolean;
}

interface ParsedReports {
  readonly reports: readonly ExecutionReport[];
  readonly malformed: boolean;
}

type TapCountKey = 'tests' | 'pass' | 'fail' | 'cancelled' | 'skipped' | 'todo';

interface TapDraft {
  readonly tests?: number;
  readonly suites?: number;
  readonly pass?: number;
  readonly fail?: number;
  readonly cancelled?: number;
  readonly skipped?: number;
  readonly todo?: number;
}

function stripAnsi(value: string): string {
  return value.replace(/\x1b\[[0-9;]*m/g, '');
}

function integer(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function isTapCountKey(value: string): value is TapCountKey {
  return value === 'tests' || value === 'pass' || value === 'fail'
    || value === 'cancelled' || value === 'skipped' || value === 'todo';
}

function nextTapKey(draft: TapDraft): TapCountKey | undefined {
  if (draft.tests === undefined) return 'tests';
  if (draft.pass === undefined) return 'pass';
  if (draft.fail === undefined) return 'fail';
  if (draft.cancelled === undefined) return 'cancelled';
  if (draft.skipped === undefined) return 'skipped';
  if (draft.todo === undefined) return 'todo';
  return undefined;
}

function completeTapCounts(draft: TapDraft): CompleteCounts | undefined {
  const { tests, pass, fail, cancelled, skipped, todo } = draft;
  if (tests === undefined || pass === undefined || fail === undefined
    || cancelled === undefined || skipped === undefined || todo === undefined) return undefined;
  if (tests !== pass + fail + cancelled + skipped + todo) return undefined;
  return { total: tests, passed: pass, failed: fail, skipped: skipped + todo, cancelled };
}

function hasTapFrame(output: string): boolean {
  const [firstLine] = output.replace(/^\n*(?:> [^\n]*\n){2,}\n*/, '').split('\n');
  return firstLine !== undefined && firstLine.trim() === 'TAP version 13'
    && /^\s*\d+\.\.\d+\s*$/m.test(output);
}

function isFileFallbackName(name: string): boolean {
  return /\.(?:cjs|mjs|js|cts|mts|ts|jsx|tsx)$/i.test(name.trim());
}

function isInside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return !isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`);
}

function isFileWithin(root: string, path: string): boolean {
  let pending = relative(root, path).split(sep);
  let current = root;
  let hops = 0;
  while (pending.length > 0) {
    const next = join(current, pending.shift() ?? '');
    if (!lstatSync(next).isSymbolicLink()) {
      current = next;
      continue;
    }
    const target = resolve(current, readlinkSync(next));
    hops += 1;
    if (hops > MAX_SYMLINK_HOPS || !isInside(root, target)) return true;
    pending = [...relative(root, target).split(sep), ...pending];
    current = root;
  }
  return lstatSync(current).isFile();
}

// Node reports a file without assertions as a passing point named after its path, so a test or
// spec suite named like a real file cannot be told apart and is not counted. A shell `cd` inside
// the command is not followed.
function workspaceFiles(workspace: TestWorkspace | undefined): NamesFile {
  if (workspace === undefined) return () => false;
  const known = new Map<string, boolean>();
  const probe = (name: string): boolean => {
    try {
      const path = resolve(workspace.cwd, name);
      const root = [resolve(workspace.root), realpathSync(workspace.root)].find((entry) => isInside(entry, path));
      return root !== undefined && isFileWithin(root, path);
    } catch {
      return false;
    }
  };
  return (name, whenExhausted = true) => {
    const cached = known.get(name);
    if (cached !== undefined) return cached;
    if (known.size >= MAX_FILE_PROBES) return whenExhausted;
    const result = probe(name);
    known.set(name, result);
    return result;
  };
}

const CONTROL_CHARACTERS: Readonly<Record<string, string>> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };

// Node prints control characters in a name as backslash sequences, which a file name can also hold.
function namesReportedFile(namesFile: NamesFile, name: string, whenExhausted?: boolean): boolean {
  return namesFile(name, whenExhausted) || namesFile(
    name.replace(/\\([bfnrtv])/g, (sequence, letter: string) => CONTROL_CHARACTERS[letter] ?? sequence),
    whenExhausted,
  );
}

type PassingPoint = 'test' | 'file-load';

function passingPoint(name: string | undefined, namesFile: NamesFile): PassingPoint | undefined {
  if (name === undefined || /\s+#\s*(?:SKIP|TODO)\b/i.test(name)) return undefined;
  return isFileFallbackName(name) || namesFile(name) ? 'file-load' : 'test';
}

function isTapSuitePoint(lines: readonly string[], index: number, indent: string): boolean {
  for (const line of lines.slice(index + 1)) {
    if (line === `${indent}  type: 'suite'`) return true;
    if (!line.startsWith(`${indent}  `) || line === `${indent}  ...`) return false;
  }
  return false;
}

function tapPassingPoint(lines: readonly string[], index: number, namesFile: NamesFile): PassingPoint | undefined {
  const match = /^(\s*)ok\s+\d+\s+- (.+)$/.exec(lines[index] ?? '');
  if (match === null || isTapSuitePoint(lines, index, match[1] ?? '')) return undefined;
  return passingPoint(match[2], match[1] === ''
    ? (name) => namesReportedFile(namesFile, name.replace(/\\([\\#])/g, '$1'))
    : () => false);
}

function specPassingPoint(lines: readonly string[], index: number, namesFile: NamesFile): PassingPoint | undefined {
  const match = /^(\s*)✔ (.+)$/.exec(lines[index] ?? '');
  if (match === null) return undefined;
  const [, indent, text = ''] = match;
  const record = /^(.*) \(\d+(?:\.\d+)?ms\)( #.*)?$/.exec(text);
  if (record === null) return undefined;
  const [, title = '', directive] = record;
  const name = `${title}${directive ?? ''}`;
  const namesTopLevelFile = indent === '' ? (entry: string) => namesReportedFile(namesFile, entry) : () => false;
  if (directive === undefined && namesTopLevelFile(name)) return 'file-load';
  const point = passingPoint(name, namesTopLevelFile);
  // Node reports a file without tests only as a top-level point.
  return point === 'file-load' && indent !== '' ? undefined : point;
}

// The spec reporter repeats a suite's name on its closing line, which reads like a passing point.
function specCloserIndexes(lines: readonly string[]): ReadonlySet<number> {
  const open: { readonly indent: number; readonly name: string; hasChild: boolean }[] = [];
  const closers = new Set<number>();
  lines.forEach((line, index) => {
    const match = /^(\s*)([▶✔✖﹣]) (.+)$/.exec(line);
    if (match === null) return;
    const [, spaces = '', symbol = '', text = ''] = match;
    const indent = spaces.length;
    const top = open.at(-1);
    if (top !== undefined && indent > top.indent) top.hasChild = true;
    if (symbol === '▶') {
      open.push({ indent, name: text, hasChild: false });
      return;
    }
    if (top?.hasChild !== true || top.indent !== indent || !text.startsWith(top.name)
      || !/^ \(\d+(?:\.\d+)?ms\)(?: #.*)?$/.test(text.slice(top.name.length))) return;
    open.pop();
    closers.add(index);
  });
  return closers;
}

// The points a Node summary block accounts for. A file name can hold a line that reads like one count.
function summarizedPoints(lines: readonly string[], index: number): number | undefined {
  const count = (at: number, key: string) =>
    integer(new RegExp(`^ℹ\\s+${key}\\s+(\\d+)\\s*$`).exec(lines[at] ?? '')?.[1]);
  const tests = count(index, 'tests');
  if (tests === undefined) return undefined;
  const suites = count(index + 1, 'suites');
  const first = index + (suites === undefined ? 1 : 2);
  const complete = ['pass', 'fail', 'cancelled', 'skipped', 'todo']
    .every((key, offset) => count(first + offset, key) !== undefined);
  return complete ? tests + (suites ?? 0) : undefined;
}

// A real report has one point line per test or suite, besides the closing lines.
function surplusPointLines(lines: readonly string[]): number {
  let surplus = -specCloserIndexes(lines).size;
  for (const [index, line] of lines.entries()) {
    if (SPEC_POINT_LINE.test(line)) surplus += 1;
    else surplus -= summarizedPoints(lines, index) ?? 0;
  }
  return surplus;
}

interface FoldedLines {
  readonly lines: readonly string[];
  readonly fileLoads: ReadonlySet<number>;
}

// Node prints a line feed in a file name as is, so the label of its load can span lines that read
// like counts or points. Blank each label that names a file and keep where it started.
function foldSplitFileLoads(lines: readonly string[], namesFile: NamesFile): FoldedLines {
  const folded = [...lines];
  const fileLoads = new Set<number>();
  const surplus = surplusPointLines(lines);
  let crossingProbes = MAX_SPLIT_CROSSING_PROBES;
  // The last line past `after` and before `before` that completes a file name for the label at `start`.
  const labelEnd = (start: number, after: number, before: number, longest: boolean): number | undefined => {
    let label = (lines[start] ?? '').slice('✔ '.length);
    let crossed = 0;
    let found: number | undefined;
    for (let next = start + 1; next < before && label.length <= MAX_SPLIT_NAME_LENGTH; next += 1) {
      const line = lines[next] ?? '';
      if (SPEC_POINT_LINE.test(line)) {
        crossed += 1;
        if (crossed > surplus) break;
      } else if (after > start && summarizedPoints(lines, next) !== undefined) break;
      const end = next > after ? /^(.*) \(\d+(?:\.\d+)?ms\)$/.exec(line) : null;
      if (end !== null) {
        if (crossed > 0) {
          if (crossingProbes === 0) break;
          crossingProbes -= 1;
        }
        if (namesReportedFile(namesFile, `${label}\n${end[1] ?? ''}`, false)) {
          found = next;
          if (!longest) break;
        }
      }
      label = `${label}\n${line}`;
    }
    return found;
  };
  const labels: { readonly start: number; readonly end: number }[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^✔ ./.test(lines[index] ?? '')) continue;
    const end = labelEnd(index, index, lines.length, false);
    if (end === undefined) continue;
    labels.push({ start: index, end });
    index = end;
  }
  // Longer names are tried only after every label is found, so they spend what the search left over.
  labels.forEach(({ start, end }, position) => {
    const longest = labelEnd(start, end, labels[position + 1]?.start ?? lines.length, true) ?? end;
    folded.fill('', start, longest + 1);
    fileLoads.add(start);
  });
  return { lines: folded, fileLoads };
}

function parseNodeCountReports(
  output: string,
  format: 'tap' | 'node-spec',
  framed: boolean,
  namesFile: NamesFile,
): ParsedReports {
  if (!framed) return { reports: [], malformed: false };
  const marker = format === 'tap' ? '#' : 'ℹ';
  const countLine = new RegExp(`^${marker}\\s+(tests|pass|fail|cancelled|skipped|todo)\\s+(\\d+)\\s*$`);
  const invalidCountLine = new RegExp(`^${marker}\\s+(tests|suites|pass|fail|cancelled|skipped|todo)(?:\\s+.*)?\\s*$`);
  const suiteLine = new RegExp(`^${marker}\\s+suites\\s+(\\d+)\\s*$`);
  const reports: ExecutionReport[] = [];
  let malformed = false;
  let draft: TapDraft | undefined;
  let namedPass = false;
  let closerPass = false;
  let fileLoads = 0;
  const finishDraft = () => {
    if (draft === undefined) return;
    const complete = completeTapCounts(draft);
    if (complete === undefined) malformed = true;
    else {
      // Without suites, a spec closing line can only belong to a parent test.
      const executed = namedPass || (closerPass && draft.suites === 0);
      reports.push({ format, counts: complete, positiveProof: executed && complete.passed > fileLoads });
    }
    draft = undefined;
    namedPass = false;
    closerPass = false;
    fileLoads = 0;
  };
  const pointAt = format === 'tap' ? tapPassingPoint : specPassingPoint;
  const rawLines = output.split('\n');
  const { lines, fileLoads: splitLoads } = format === 'tap'
    ? { lines: rawLines, fileLoads: new Set<number>() }
    : foldSplitFileLoads(rawLines, namesFile);
  const closers = format === 'tap' ? new Set<number>() : specCloserIndexes(lines);
  for (const [index, line] of lines.entries()) {
    const match = countLine.exec(line);
    if (match === null) {
      const suites = integer(suiteLine.exec(line)?.[1]);
      if (suites !== undefined) {
        if (draft?.suites !== undefined) malformed = true;
        if (draft !== undefined) draft = { ...draft, suites };
        continue;
      }
      if (invalidCountLine.test(line)) {
        malformed = true;
        draft = undefined;
      } else if (draft !== undefined) finishDraft();
      const point = splitLoads.has(index) ? 'file-load' : pointAt(lines, index, namesFile);
      if (closers.has(index)) closerPass ||= point === 'test';
      else if (point === 'test') namedPass = true;
      else if (point === 'file-load') fileLoads += 1;
      continue;
    }
    const rawKey = match[1];
    const count = integer(match[2]);
    if (rawKey === undefined || !isTapCountKey(rawKey) || count === undefined) {
      malformed = true;
      draft = undefined;
      continue;
    }
    if (rawKey === 'tests') {
      if (draft !== undefined) malformed = true;
      draft = { tests: count };
      continue;
    }
    if (draft === undefined || nextTapKey(draft) !== rawKey) {
      malformed = true;
      draft = undefined;
      continue;
    }
    if (rawKey === 'pass') draft = { ...draft, pass: count };
    else if (rawKey === 'fail') draft = { ...draft, fail: count };
    else if (rawKey === 'cancelled') draft = { ...draft, cancelled: count };
    else if (rawKey === 'skipped') draft = { ...draft, skipped: count };
    else if (rawKey === 'todo') draft = { ...draft, todo: count };
    if (rawKey === 'todo') finishDraft();
  }
  finishDraft();
  return { reports, malformed };
}

function parseNodeReports(output: string, namesFile: NamesFile): ParsedReports {
  const tap = parseNodeCountReports(output, 'tap', hasTapFrame(output), namesFile);
  const spec = parseNodeCountReports(output, 'node-spec', true, namesFile);
  return { reports: [...tap.reports, ...spec.reports], malformed: tap.malformed || spec.malformed };
}

function countValues(body: string, label: string): readonly number[] | undefined {
  const values: number[] = [];
  const expression = new RegExp(`(?:^|[\\s,|])(\\d+)\\s+${label}\\b`, 'g');
  for (const match of body.matchAll(expression)) {
    const value = integer(match[1]);
    if (value === undefined) return undefined;
    values.push(value);
  }
  return values;
}

function optionalSingle(values: readonly number[]): number | undefined {
  const [first] = values;
  if (values.length === 0) return 0;
  return values.length === 1 ? first : undefined;
}

function requiredSingle(values: readonly number[]): number | undefined {
  const [first] = values;
  return values.length === 1 ? first : undefined;
}

type FrameworkLineParse =
  | { readonly kind: 'none' }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'report'; readonly report: ExecutionReport };

function hasOnlySupportedSegments(format: TestExecutionFormat, body: string): boolean {
  const withoutVitestTotal = format === 'vitest' ? body.replace(/\s*\(\d+\)\s*$/, '') : body;
  const labels = format === 'jest' ? 'passed|failed|skipped|todo|cancelled|total' : 'passed|failed|skipped|todo|cancelled';
  const segment = new RegExp(`^\\s*\\d+\\s+(?:${labels})\\s*$`);
  return withoutVitestTotal.trim().length > 0
    && withoutVitestTotal.split(/[,|]/).every((entry) => segment.test(entry));
}

function malformedOrReport(format: TestExecutionFormat, body: string): FrameworkLineParse {
  if (!hasOnlySupportedSegments(format, body)) {
    return /\d/.test(body) ? { kind: 'malformed' } : { kind: 'none' };
  }
  const passedValues = countValues(body, 'passed');
  const failedValues = countValues(body, 'failed');
  const skippedValues = countValues(body, 'skipped');
  const todoValues = countValues(body, 'todo');
  const cancelledValues = countValues(body, 'cancelled');
  if (passedValues === undefined || failedValues === undefined || skippedValues === undefined
    || todoValues === undefined || cancelledValues === undefined) return { kind: 'malformed' };

  const totalValues = format === 'jest' ? countValues(body, 'total') : (() => {
    const match = /\((\d+)\)\s*$/.exec(body);
    const value = integer(match?.[1]);
    return value === undefined ? [] : [value];
  })();
  if (totalValues === undefined) return { kind: 'malformed' };
  const categoryCount = [passedValues, failedValues, skippedValues, todoValues, cancelledValues]
    .filter((values) => values.length > 0).length;
  if (totalValues.length === 0 && categoryCount === 0) return { kind: 'none' };

  const total = requiredSingle(totalValues);
  const passed = optionalSingle(passedValues);
  const failed = optionalSingle(failedValues);
  const skipped = optionalSingle(skippedValues);
  const todo = optionalSingle(todoValues);
  const cancelled = optionalSingle(cancelledValues);
  if (total === undefined || passed === undefined || failed === undefined || skipped === undefined
    || todo === undefined || cancelled === undefined) return { kind: 'malformed' };
  if (total !== passed + failed + skipped + todo + cancelled) return { kind: 'malformed' };
  return {
    kind: 'report',
    report: {
      format,
      counts: { total, passed, failed, skipped: skipped + todo, cancelled },
      positiveProof: true,
    },
  };
}

function parseFrameworkLine(line: string): FrameworkLineParse {
  const jest = /^\s*Tests:\s*(.*?)\s*$/.exec(line);
  if (jest !== null && jest[1] !== undefined) return malformedOrReport('jest', jest[1]);
  const vitest = /^\s*Tests\s+(.*?)\s*$/.exec(line);
  if (vitest !== null && vitest[1] !== undefined) return malformedOrReport('vitest', vitest[1]);
  return { kind: 'none' };
}

function parseFrameworkReports(output: string): ParsedReports {
  const reports: ExecutionReport[] = [];
  let malformed = false;
  for (const line of output.split('\n')) {
    const parsed = parseFrameworkLine(line);
    if (parsed.kind === 'report') reports.push(parsed.report);
    else if (parsed.kind === 'malformed') malformed = true;
  }
  return { reports, malformed };
}

function sameCounts(left: CompleteCounts, right: CompleteCounts): boolean {
  return left.total === right.total && left.passed === right.passed && left.failed === right.failed
    && left.skipped === right.skipped && left.cancelled === right.cancelled;
}

function sameReport(left: ExecutionReport, right: ExecutionReport): boolean {
  return left.format === right.format && sameCounts(left.counts, right.counts);
}

function dedupeReports(reports: readonly ExecutionReport[]): readonly ExecutionReport[] {
  const unique: ExecutionReport[] = [];
  for (const report of reports) {
    const index = unique.findIndex((entry) => sameReport(entry, report));
    if (index === -1) {
      unique.push(report);
      continue;
    }
    const existing = unique[index];
    if (existing !== undefined && report.positiveProof && !existing.positiveProof) {
      unique[index] = { ...existing, positiveProof: true };
    }
  }
  return unique;
}

function statusOf(counts: CompleteCounts): TestExecutionEvidence['status'] {
  if (counts.failed > 0 || counts.cancelled > 0) return 'failure';
  if (counts.passed > 0) return 'success';
  if (counts.skipped > 0) return 'skipped';
  return 'not-run';
}

function evidenceWithCounts(
  counts: CompleteCounts,
  status: TestExecutionEvidence['status'],
  format: TestExecutionFormat | undefined,
): TestExecutionEvidence {
  return {
    status,
    ...(format === undefined ? {} : { format }),
    total: counts.total,
    passed: counts.passed,
    failed: counts.failed,
    skipped: counts.skipped,
    cancelled: counts.cancelled,
  };
}

function fallbackEvidence(exitCode: number): TestExecutionEvidence {
  return { status: exitCode === 0 ? 'unknown' : 'failure' };
}

function consensus(reports: readonly ExecutionReport[]): {
  readonly counts: CompleteCounts;
  readonly format?: TestExecutionFormat;
  readonly positiveProof: boolean;
} | undefined {
  const [first, ...rest] = reports;
  if (first === undefined || !rest.every((report) => sameCounts(report.counts, first.counts))) return undefined;
  const format = rest.every((report) => report.format === first.format) ? first.format : undefined;
  return {
    counts: first.counts,
    ...(format === undefined ? {} : { format }),
    positiveProof: reports.some((report) => report.positiveProof),
  };
}

function parseOutput(output: string, namesFile: NamesFile): ParsedReports {
  const node = parseNodeReports(output, namesFile);
  const framework = parseFrameworkReports(output);
  return { reports: [...node.reports, ...framework.reports], malformed: node.malformed || framework.malformed };
}

function parseStream(output: string, namesFile: NamesFile): ParsedReports {
  return parseOutput(stripAnsi(output).replace(/\r\n?/g, '\n'), namesFile);
}

export function classifyTestExecution(input: TestExecutionInput): TestExecutionEvidence {
  if (input.startupFailure !== undefined) return { status: 'not-run' };
  const namesFile = workspaceFiles(input.workspace);
  const stdout = parseStream(input.stdout, namesFile);
  const stderr = parseStream(input.stderr, namesFile);
  const reports = dedupeReports([...stdout.reports, ...stderr.reports]);
  const malformed = stdout.malformed || stderr.malformed;
  const hasFailure = reports.some((report) => report.counts.failed > 0 || report.counts.cancelled > 0);
  if (hasFailure) {
    if (reports.length === 1) {
      const [report] = reports;
      if (report !== undefined) return evidenceWithCounts(report.counts, 'failure', report.format);
    }
    return { status: 'failure' };
  }
  if (malformed || reports.length === 0) return fallbackEvidence(input.exitCode);
  const agreed = consensus(reports);
  if (agreed === undefined) return fallbackEvidence(input.exitCode);
  const base = statusOf(agreed.counts);
  const status = input.exitCode !== 0 && base === 'success'
    ? 'failure'
    : base === 'success' && !agreed.positiveProof ? 'unknown' : base;
  return evidenceWithCounts(agreed.counts, status, agreed.format);
}
