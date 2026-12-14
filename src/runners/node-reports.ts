import { completeTapCounts, hasTapFrame, integer, isTapCountKey, nextTapKey, type TapDraft } from './report-counts.js';
import type { ExecutionReport, ParsedReports } from './report-decision.js';
import { specPassingPoint, tapPassingPoint } from './report-points.js';
import type { NamesFile } from './report-files.js';
import type { splitReportLines } from './report-lines.js';
import { foldSplitFileLoads } from './fold-spec-loads.js';
import { specCloserIndexes } from './spec-shape.js';

type ReportLines = ReturnType<typeof splitReportLines>;

const TAP_HEADER = 'TAP version 13';

// Node's TAP reporter prints ANSI codes in a file name as is, so only the raw line still names the file.
function tapPoint(lines: readonly string[], source: ReportLines, index: number, namesFile: NamesFile) {
  const point = tapPassingPoint(lines, index, namesFile);
  if (point !== 'test' || source.lines[index] === lines[index]) return point;
  return tapPassingPoint(source.lines, index, namesFile) === 'file-load' ? 'file-load' : point;
}

function parseNodeCountReports(
  output: string,
  source: ReportLines,
  format: 'tap' | 'node-spec',
  framed: boolean,
  namesFile: NamesFile,
): ParsedReports {
  if (!framed && !output.includes(TAP_HEADER)) return { reports: [], malformed: false };
  const marker = format === 'tap' ? '#' : 'ℹ';
  const countLine = new RegExp(`^${marker}\\s+(tests|pass|fail|cancelled|skipped|todo)\\s+(\\d+)\\s*$`);
  const invalidCountLine = new RegExp(`^${marker}\\s+(tests|suites|pass|fail|cancelled|skipped|todo)(?:\\s+.*)?\\s*$`);
  const suiteLine = new RegExp(`^${marker}\\s+suites\\s+(\\d+)\\s*$`);
  const reports: ExecutionReport[] = [];
  let malformed = false;
  let tap: { planned: boolean; expected?: number; points: number; failure?: 'pending' | 'confirmed' } | undefined;
  let unfinishedTapFailure = false;
  let draft: TapDraft | undefined;
  let namedPass = false;
  let closerPass = false;
  let fileLoads = 0;
  let fileLikeClosers = 0;
  const resetReport = () => {
    draft = undefined;
    namedPass = false;
    closerPass = false;
    fileLoads = 0;
    fileLikeClosers = 0;
  };
  const markMalformed = () => {
    malformed = true;
    if (tap !== undefined) tap.planned = false;
  };
  const finishDraft = (end: number) => {
    if (draft === undefined) return;
    const complete = completeTapCounts(draft);
    if (complete === undefined) {
      markMalformed();
      resetReport();
      return;
    }
    const negative = complete.failed > 0 || complete.cancelled > 0;
    const matchesPlan = tap?.expected !== undefined && tap.expected > 0
      && tap.expected === (tap.points === 0 ? complete.total : tap.points);
    const plannedTap = tap?.planned === true && (!negative || matchesPlan);
    const tapFailure = plannedTap && negative;
    unfinishedTapFailure ||= tap !== undefined && (tap.failure === 'confirmed' || negative) && !tapFailure;
    tap = undefined;
    if (tapFailure) reports.push({ format, counts: complete, positiveProof: false });
    else if (framed && (format === 'node-spec' || plannedTap)) {
      // Without suites, a spec closing line can only belong to a parent test.
      const executed = namedPass || (closerPass && draft.suites === 0);
      const unproven = fileLoads + (loadLimits[end] ?? 0);
      const positiveProof = executed && complete.passed > unproven;
      const splitOnly = format === 'node-spec' && !positiveProof && namedPass
        && draft.suites === 0 && complete.passed > fileLoads + fileLikeClosers;
      reports.push({ format, counts: complete, positiveProof, ...(splitOnly ? { splitOnly: true } : {}) });
    }
    resetReport();
  };
  const outputLines = output.split('\n');
  const { lines, fileLoads: splitLoads, loadLimits } = format === 'tap'
    ? { lines: outputLines, fileLoads: new Set<number>(), loadLimits: [] }
    : foldSplitFileLoads(outputLines, source, namesFile);
  const closers = format === 'tap' ? new Set<number>() : specCloserIndexes(lines);
  for (const [index, line] of lines.entries()) {
    const match = countLine.exec(line);
    if (match === null) {
      const suites = integer(suiteLine.exec(line)?.[1]);
      if (suites !== undefined) {
        if (draft?.suites !== undefined) markMalformed();
        if (draft !== undefined) draft = { ...draft, suites };
        continue;
      }
      if (invalidCountLine.test(line)) {
        markMalformed();
        draft = undefined;
      } else if (draft !== undefined) finishDraft(index);
      if (format === 'tap' && /^TAP version \d+\s*$/.test(line)) {
        unfinishedTapFailure ||= tap?.failure === 'confirmed';
        resetReport();
        tap = line.trimEnd() === TAP_HEADER ? { planned: false, points: 0 } : undefined;
      } else if (tap !== undefined) {
        const plan = /^(\d+)\.\.(\d+)\s*$/.exec(line);
        if (plan !== null) {
          tap.planned ||= plan[1] === '1';
          tap.expected = tap.expected === undefined && plan[1] === '1' ? integer(plan[2]) ?? 0 : 0;
          if (tap.planned && tap.failure === 'pending') tap.failure = 'confirmed';
        } else if (line.startsWith('Bail out!')) {
          tap.failure = 'confirmed';
        } else if (/^(?:not )?ok(?:\s|$)/.test(line)) {
          tap.points += 1;
          if (line.startsWith('not ') && !/\s#\s*(?:SKIP|TODO)\b/i.test(line)) {
            if (tap.planned || /^not ok(?:\s+\d+)?\s+-\s+\S/.test(line)) tap.failure = 'confirmed';
            else tap.failure ??= 'pending';
          }
        }
      }
      if (!framed) continue;
      const point = splitLoads.has(index) ? 'file-load' : format === 'tap'
        ? tapPoint(lines, source, index, namesFile)
        : specPassingPoint(lines, index, namesFile, source.lines[index] ?? '');
      if (closers.has(index)) {
        closerPass ||= point === 'test';
        if (point === 'file-load') fileLikeClosers += 1;
      } else if (point === 'test') namedPass = true;
      else if (point === 'file-load') fileLoads += 1;
      continue;
    }
    const rawKey = match[1];
    const count = integer(match[2]);
    if (rawKey === undefined || !isTapCountKey(rawKey) || count === undefined) {
      markMalformed();
      draft = undefined;
      continue;
    }
    if (rawKey === 'tests') {
      if (draft !== undefined) markMalformed();
      draft = { tests: count };
      continue;
    }
    if (draft === undefined || nextTapKey(draft) !== rawKey) {
      markMalformed();
      draft = undefined;
      continue;
    }
    if (rawKey === 'pass') draft = { ...draft, pass: count };
    else if (rawKey === 'fail') draft = { ...draft, fail: count };
    else if (rawKey === 'cancelled') draft = { ...draft, cancelled: count };
    else if (rawKey === 'skipped') draft = { ...draft, skipped: count };
    else if (rawKey === 'todo') draft = { ...draft, todo: count };
    if (rawKey === 'todo') finishDraft(index);
  }
  finishDraft(lines.length - 1);
  return { reports, malformed: (framed && malformed) || unfinishedTapFailure || tap?.failure === 'confirmed' };
}

export function parseNodeReports(output: string, source: ReportLines, namesFile: NamesFile): ParsedReports {
  const tap = parseNodeCountReports(output, source, 'tap', hasTapFrame(output), namesFile);
  const spec = parseNodeCountReports(output, source, 'node-spec', true, namesFile);
  return { reports: [...tap.reports, ...spec.reports], malformed: tap.malformed || spec.malformed };
}
