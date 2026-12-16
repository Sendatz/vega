import type { TestExecutionEvidence } from '../types.js';
import { isFileFallbackName, namesReportedFile, type NamesFile } from './report-files.js';
import { specPassingPoint } from './report-points.js';
import { splitReportLines } from './report-lines.js';
import { hasSpecAssertionFailures } from './spec-assertion-failures.js';

type Row = { readonly mark: '✔' | '✖' | '﹣'; readonly label: string; readonly duration: number; readonly line: string; readonly omission: 'skip' | 'todo' | undefined };

const TIME = String.raw`(?:\d+)(?:\.\d+)?`;
const ROW = new RegExp(String.raw`^(✔|✖|﹣) (.+) \((${TIME})ms\)(?: (#.*))?$`);
const COUNTS = ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo'] as const;

function readRow(line: string, namesFile: NamesFile): Row | undefined {
  const match = ROW.exec(line);
  if (match === null) return undefined;
  const mark = match[1];
  const label = match[2];
  const durationText = match[3];
  const directive = match[4];
  if ((mark !== '✔' && mark !== '✖' && mark !== '﹣') || label === undefined || label.trim() === '' || durationText === undefined) return undefined;
  const duration = Number(durationText);
  if (!Number.isFinite(duration) || duration < 0) return undefined;
  if (/(?:^|\s)#\s*(?:SKIP|TODO)(?:\s|$)/i.test(label)) return undefined;
  const skipped = /^#\s*SKIP(?:\s|$)/i.test(directive ?? '');
  const todo = /^#\s*TODO(?:\s|$)/i.test(directive ?? '');
  if (mark === '﹣') return skipped || todo ? { mark, label, duration, line, omission: todo ? 'todo' : 'skip' } : undefined;
  if (mark === '✔' && todo) return { mark: '﹣', label, duration, line, omission: 'todo' };
  if (directive !== undefined) return undefined;
  const passingLine = mark === '✔' ? line : line.replace(/^✖ /, '✔ ');
  const point = specPassingPoint([passingLine], 0, namesFile, passingLine);
  if (point !== 'test' || isFileFallbackName(label) || namesReportedFile(namesFile, label)) return undefined;
  return { mark, label, duration, line, omission: undefined };
}

function reportCounts(lines: readonly string[], start: number): readonly number[] | undefined {
  if (lines[start] === undefined) return undefined;
  const counts: number[] = [];
  for (const [offset, key] of COUNTS.entries()) {
    const match = new RegExp(`^ℹ ${key} (\\d+)$`).exec(lines[start + offset] ?? '');
    const value = Number(match?.[1]);
    if (!Number.isSafeInteger(value) || value < 0) return undefined;
    counts.push(value);
  }
  return counts;
}

function countMatchesExecution(counts: readonly number[], execution: TestExecutionEvidence): boolean {
  const [total, suites, passed, failed, cancelled, skipped, todo] = counts;
  return total !== undefined && suites === 0 && passed !== undefined && failed !== undefined
    && cancelled === 0 && skipped !== undefined && todo !== undefined
    && execution.total === total && execution.passed === passed && execution.failed === failed
    && execution.cancelled === cancelled && execution.skipped === skipped + todo
    && total === passed + failed + skipped + todo;
}

export function nodeReproSpecTargets(
  output: string,
  execution: TestExecutionEvidence,
  namesFile: NamesFile,
  workspaceDigest: string | undefined,
): readonly string[] | undefined {
  if (execution.format !== 'node-spec' || execution.cancelled !== 0
    || (execution.status !== 'success' && execution.status !== 'failure')) return undefined;
  const report = splitReportLines(output);
  const lines = report.lines;
  if (lines.length < 10 || lines.at(-1) !== '') return undefined;
  const summary = lines.findIndex((line) => /^ℹ tests \d+$/.test(line));
  if (summary < 1) return undefined;
  const rows = lines.slice(0, summary).map((line) => readRow(line, namesFile));
  if (rows.some((row) => row === undefined)) return undefined;
  const points = rows.filter((row): row is Row => row !== undefined);
  if (points.length === 0 || new Set(points.map((row) => row.label)).size !== points.length) return undefined;
  const counts = reportCounts(lines, summary);
  if (counts === undefined || !countMatchesExecution(counts, execution) || counts[0] !== points.length) return undefined;
  const [total, , passed, failed, , skipped, todo] = counts;
  if (total === undefined || passed === undefined || failed === undefined || skipped === undefined || todo === undefined) return undefined;
  const passing = points.filter((row) => row.mark === '✔');
  const failing = points.filter((row) => row.mark === '✖');
  const omitted = points.filter((row) => row.mark === '﹣');
  if (passing.length !== passed || failing.length !== failed
    || omitted.filter((row) => row.omission === 'skip').length !== skipped
    || omitted.filter((row) => row.omission === 'todo').length !== todo) return undefined;
  const durationLine = lines[summary + COUNTS.length];
  if (!new RegExp(`^ℹ duration_ms ${TIME}$`).test(durationLine ?? '')) return undefined;
  const durationText = /^ℹ duration_ms (.+)$/.exec(durationLine ?? '')?.[1];
  if (durationText === undefined || !Number.isFinite(Number(durationText))) return undefined;
  const tail = summary + COUNTS.length + 1;
  if (failed === 0) {
    if (execution.status !== 'success' || passed === 0 || tail !== lines.length - 1 || lines[tail] !== '') return undefined;
    return passing.map((row) => row.label);
  }
  if (execution.status !== 'failure' || passed + failed === 0) return undefined;
  if (workspaceDigest === undefined
    || !hasSpecAssertionFailures(lines, tail + 1, failing.map((row) => row.line), workspaceDigest)) return undefined;
  return failing.map((row) => row.label);
}
