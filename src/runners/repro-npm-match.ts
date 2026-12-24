import { basename } from 'node:path/win32';
import type { TestExecutionEvidence } from '../types.js';
import { nodeReproMode } from '../core/repro-node-mode.js';
import { integer } from './report-counts.js';
import { isFileFallbackName, namesReportedFile, type NamesFile } from './report-files.js';
import { splitReportLines } from './report-lines.js';
import { classifyTestExecution } from './test-evidence.js';

// npm run-script prints this banner to stdout only, with "> " before every line of a multi-line script.
const BANNER = /^(\r?\n)> [^\r\n]+\1(?:> [^\r\n]*\1)+\1/;
const SCRIPT_COMMAND = /^(?:t|tst?|test?|start|rum|urn?)$/;
const CLEAR_VERB = /^(?:i|install|ci|add|exec|x|view|info|show)$/;
const VALUE_FLAG = /^--?(?:prefix|C|workspace|w|loglevel|userconfig|globalconfig|registry|reg|cache|script-shell|node-options|location|L|include|omit)$/;
const BOOLEAN_FLAG = /^--(?:silent|offline)$/;

const NODE_REPORT_LINES = [
  /^ *# (?:suites|cancelled|duration_ms) \d/m,
  /^ *(?:failureType: '|type: '(?:test|suite)'$)/m,
  /^TAP version 13\s*(?![\s\S])/m,
  /^ℹ (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) /m,
  /^✖ failing tests:$/m,
  /^[✔✖] \S.* \(\d+(?:\.\d+)?ms\)/m,
  /^ +[✔✖] \S.* \(\d+\.\d+ms\)/m,
];

// npm also reads camelCase as kebab-case.
function kebabCase(arg: string): string {
  return arg.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

function isScriptVerb(arg: string): boolean {
  const verb = kebabCase(arg);
  return SCRIPT_COMMAND.test(verb) || verb.startsWith('run') && 'run-script'.startsWith(verb);
}

// Which flags take a value differs between npm versions, so the word after an unlisted flag may be its value or the
// command. A script command in either position is accepted, and the stored report then has to prove a Node failure.
function mayRunNpmScript(args: readonly string[]): boolean {
  let mayBeValue = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (!/^-./.test(arg)) {
      if (isScriptVerb(arg)) return true;
      if (!mayBeValue || CLEAR_VERB.test(kebabCase(arg))) return false;
      mayBeValue = false;
      continue;
    }
    if (/^-{2,}$/.test(arg)) return isScriptVerb(args[index + 1] ?? '');
    const next = args[index + 1] ?? '';
    mayBeValue = !arg.includes('=') && !VALUE_FLAG.test(arg) && !BOOLEAN_FLAG.test(arg);
    if (VALUE_FLAG.test(arg) ? !next.startsWith('-') : BOOLEAN_FLAG.test(arg) && (next === 'true' || next === 'false')) index += 1;
  }
  return false;
}

export function isNpmScriptRepro(command: readonly string[]): boolean {
  const [executable = '', ...args] = command;
  return /^npm(?:\.(?:cmd|exe|ps1))?$/i.test(basename(executable)) && mayRunNpmScript(args);
}

export function withoutNpmBanner(stdout: string): string {
  return stdout.replace(BANNER, '');
}

// A later lifecycle script, such as posttest, prints its own banner after the report.
export function npmReportText(stdout: string): string {
  const text = withoutNpmBanner(stdout);
  const summary = Math.max(text.lastIndexOf('\n# duration_ms '), text.lastIndexOf('\nℹ duration_ms '));
  if (summary === -1) return text;
  const reportEnd = /\n[^\r\n]*\r?\n(?:[#ℹ] [^\r\n]*\r?\n)*/y;
  reportEnd.lastIndex = summary;
  reportEnd.exec(text);
  const later = text.slice(reportEnd.lastIndex);
  const separate = BANNER.test(later) && !hasNodeTestEvidence(later)
    && classifyTestExecution({ exitCode: 0, stdout: later, stderr: '' }).status === 'unknown';
  return separate ? text.slice(0, reportEnd.lastIndex) : text;
}

function announcesNodeTest(line: string): boolean {
  return line.startsWith('> ') && [...line.matchAll(/\bnode(?:\.exe)?\s[^;&|]*/g)]
    .some(([call]) => nodeReproMode(call.trim().split(/\s+/).slice(1)) === 'test');
}

export function hasNodeTestEvidence(output: string): boolean {
  const { lines } = splitReportLines(output.replace(/\x1b\[[0-9;]*m/g, ''));
  const text = lines.join('\n');
  // node-tap also prints subtests, but times its points inline.
  const nodeSubtest = /^# Subtest: /m.test(text) && !/^ *(?:not )?ok .* # time=/m.test(text);
  return nodeSubtest || NODE_REPORT_LINES.some((pattern) => pattern.test(text)) || lines.some(announcesNodeTest);
}

type Status = 'pass' | 'fail' | 'skip' | 'todo';

interface Row {
  readonly path: string[];
  // The spec reporter does not say whether a row is a test or a suite.
  readonly kind: 'test' | 'suite' | 'unknown';
  readonly status: Status;
  readonly parent: boolean;
  readonly ownFailure: boolean;
}

type Counts = NonNullable<ReturnType<typeof readCounts>>;

function readCounts(lines: readonly string[], mark: '#' | 'ℹ') {
  const start = lines.findIndex((line) => new RegExp(`^${mark} tests \\d+$`).test(line));
  if (start === -1) return undefined;
  const [tests, suites, pass, fail, cancelled, skip, todo] = ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo']
    .map((key, offset) => integer(new RegExp(`^${mark} ${key} (\\d+)$`).exec(lines[start + offset] ?? '')?.[1]));
  if (tests === undefined || suites === undefined || pass === undefined || fail === undefined
    || cancelled === undefined || skip === undefined || todo === undefined
    || !new RegExp(`^${mark} duration_ms \\d+(?:\\.\\d+)?$`).test(lines[start + 7] ?? '')) return undefined;
  let end = start + 8;
  while (lines[end]?.startsWith(`${mark} `)) end += 1;
  return { start, end, suites, byStatus: { pass, fail: fail + cancelled, skip, todo } };
}

function matchesCounts(rows: readonly Row[], counts: Counts): boolean {
  let suites = 0;
  for (const status of ['pass', 'fail', 'skip', 'todo'] as const) {
    const listed = rows.filter((row) => row.status === status);
    const surplus = listed.length - counts.byStatus[status];
    const known = listed.filter(({ kind }) => kind === 'suite').length;
    if (surplus < 0 || listed.some(({ kind }) => kind !== 'unknown') && surplus !== known) return false;
    suites += surplus;
  }
  return suites === counts.suites;
}

function tapDiagnostics(lines: readonly string[], start: number, indent: string) {
  if (lines[start] !== `${indent}  ---`) return undefined;
  const values = new Map<string, string>();
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line === `${indent}  ...`) return { end: index, type: values.get('type'), failureType: values.get('failureType') };
    if (line !== '' && !line.startsWith(`${indent}  `)) return undefined;
    const [, key, value = ''] = /^(type|failureType): (.*)$/.exec(line.slice(indent.length + 2)) ?? [];
    if (key === undefined) continue;
    if (values.has(key)) return undefined;
    values.set(key, value);
  }
  return undefined;
}

// Node prints a parent after its children, and prefixes test output with "# ", so no output reads as a point.
function tapRows(lines: readonly string[], counts: Counts): readonly Row[] | undefined {
  if (lines[0] !== 'TAP version 13' || counts.end !== lines.length - 1 || lines[counts.end] !== '') return undefined;
  const levels: { points: number; planned: boolean; readonly rows: Row[] }[] = [];
  for (let index = 1; index < counts.start; index += 1) {
    const [, indent = '', text = ''] = /^((?: {4})*)(.*)$/.exec(lines[index] ?? '') ?? [];
    if (/^#(?: |$)/.test(text)) continue;
    const depth = indent.length / 4;
    const level = levels[depth] ??= { points: 0, planned: false, rows: [] };
    if (level.planned) return undefined;
    const plan = /^1\.\.(\d+)$/.exec(text);
    if (plan !== null) {
      if (level.points === 0 || plan[1] !== String(level.points)) return undefined;
      level.planned = true;
      continue;
    }
    const point = /^(not )?ok (\d+) - ((?:\\.|[^\\#])+?)(?: # (SKIP|TODO)(?: .*)?)?$/.exec(text);
    const name = point?.[3];
    const children = levels[depth + 1];
    level.points += 1;
    if (point === null || name === undefined || point[2] !== String(level.points) || levels.length > depth + 2
      || (children === undefined ? lines[index - 1] !== `${indent}# Subtest: ${name}` : !children.planned)) return undefined;
    const block = tapDiagnostics(lines, index + 1, indent);
    const kind = block?.type === "'test'" ? 'test' : block?.type === "'suite'" ? 'suite' : undefined;
    const failed = point[1] !== undefined;
    if (block === undefined || kind === undefined || failed !== (block.failureType !== undefined)) return undefined;
    for (const row of children?.rows ?? []) {
      row.path.unshift(name);
      level.rows.push(row);
    }
    levels.length = depth + 1;
    const status = point[4] === 'SKIP' ? 'skip' : point[4] === 'TODO' ? 'todo' : failed ? 'fail' : 'pass';
    level.rows.push({
      path: [name], kind, status, parent: children !== undefined,
      ownFailure: status === 'fail' && (children === undefined || block.failureType !== "'subtestsFailed'"),
    });
    index = block.end;
  }
  return levels.length === 1 && levels[0]?.planned === true ? levels[0].rows : undefined;
}

function listedSpecFailures(lines: readonly string[], start: number): readonly string[] | undefined {
  if (lines.at(-1) !== '') return undefined;
  if (start === lines.length - 1) return [];
  if (lines[start] !== '' || lines[start + 1] !== '✖ failing tests:' || lines[start + 2] !== '') return undefined;
  const listed: string[] = [];
  for (let index = start + 3; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line === '' || line.startsWith('  ')) continue;
    if (!/^test at .+:\d+:\d+$/.test(line)) return undefined;
    index += 1;
    listed.push(lines[index] ?? '');
  }
  return listed;
}

// Test output reaches a spec report unmarked. The counts expose an added or a hidden row.
function specRows(lines: readonly string[], counts: Counts): readonly Row[] | undefined {
  const listed = listedSpecFailures(lines, counts.end);
  if (listed === undefined) return undefined;
  const rows: Row[] = [];
  const open: { readonly name: string; hasChild: boolean }[] = [];
  let reported = 0;
  for (const line of lines.slice(0, counts.start)) {
    const opened = /^((?: {2})*)▶ (.+)$/.exec(line);
    // A test cancelled before it starts has no duration.
    const match = /^((?: {2})*)([✔✖﹣]) (.+) \(\d+(?:\.\d+)?ms\)( # .*)?$/.exec(line) ?? /^((?: {2})*)(✖) (.+)$/.exec(line);
    const [, indent = '', mark, name = ''] = match ?? opened ?? [];
    if (match === null && opened === null) {
      if (/[✔✖﹣] /.test(line) && /\(\d+(?:\.\d+)?ms\)/.test(line)) return undefined;
      continue;
    }
    const depth = indent.length / 2;
    const closing = opened === null && depth === open.length - 1 ? open.pop() : undefined;
    if (depth !== open.length || closing !== undefined && (closing.name !== name || !closing.hasChild)) return undefined;
    const parent = open.at(-1);
    if (parent !== undefined) parent.hasChild = true;
    if (opened !== null) {
      open.push({ name: opened[2] ?? '', hasChild: false });
      continue;
    }
    const status = mark === '﹣' ? 'skip' : match?.[4] !== undefined ? 'todo' : mark === '✖' ? 'fail' : 'pass';
    const isListed = mark === '✖' && listed[reported] === line.slice(indent.length);
    if (isListed) reported += 1;
    else if (mark === '✖' && closing === undefined) return undefined;
    rows.push({
      path: [...open.map((entry) => entry.name), name], kind: 'unknown', status, parent: closing !== undefined, ownFailure: isListed && status === 'fail',
    });
  }
  if (open.length > 0 || reported !== listed.length) return undefined;
  // More passing suites than passing parents means that a childless row is an empty suite, not a test.
  const passing = rows.filter(({ status }) => status === 'pass');
  const emptySuites = passing.length - counts.byStatus.pass > passing.filter(({ parent }) => parent).length;
  return emptySuites && counts.byStatus.fail === 0 ? undefined : rows;
}

export function npmReproTargets(output: string, { format, status }: TestExecutionEvidence, namesFile: NamesFile): readonly string[] | undefined {
  if (format !== 'tap' && format !== 'node-spec' || status !== 'success' && status !== 'failure') return undefined;
  const { lines } = splitReportLines(output);
  const counts = readCounts(lines, format === 'tap' ? '#' : 'ℹ');
  const rows = counts === undefined ? undefined : format === 'tap' ? tapRows(lines, counts) : specRows(lines, counts);
  if (counts === undefined || rows === undefined || !matchesCounts(rows, counts)) return undefined;
  const uses = new Map<string, number>();
  const identified = rows.map((row) => {
    const id = JSON.stringify([row.kind, ...row.path]);
    uses.set(id, (uses.get(id) ?? 0) + 1);
    return { row, id, file: row.path.length === 1 && !row.parent && isFileFallbackName(row.path[0] ?? '') };
  });
  const isDuplicate = (id: string) => (uses.get(id) ?? 0) > 1;
  if (identified.some(({ row, id }) => !row.parent && isDuplicate(id))) return undefined;
  if (status === 'success') {
    if (rows.some((row) => row.status === 'fail')) return undefined;
    return identified.filter(({ row, id, file }) => row.status === 'pass' && !file && !isDuplicate(id)).map(({ id }) => id);
  }
  const failures = identified.filter(({ row }) => row.ownFailure);
  const unusable = failures.some(({ row, id, file }) => file || isDuplicate(id)
    || row.path.length === 1 && !row.parent && namesReportedFile(namesFile, (row.path[0] ?? '').replace(/\\([\\#])/g, '$1')));
  return unusable ? undefined : failures.map(({ id }) => id);
}
