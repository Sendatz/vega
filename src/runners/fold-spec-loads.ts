import { namesReportedFile, type NamesFile } from './report-files.js';
import type { splitReportLines } from './report-lines.js';
import { possibleSplitLoads, unresolvedLoadLimits } from './possible-split-loads.js';
import { specPassingPoint } from './report-points.js';
import { SPEC_POINT_LINE, printedSpecName, specCloserIndexes, summarizedPoints, surplusPointLines } from './spec-shape.js';
import { crossingSpans, MAX_SPAN_NAME_LENGTH, spanContext, spanName, type SpecSpan } from './spec-span-candidates.js';
import { relevantSpans, type SpecPointKind } from './spec-span-relevance.js';
import { specRuns, specSummaryBlocks } from './spec-summary-blocks.js';

type ReportLines = ReturnType<typeof splitReportLines>;

const MAX_SPLIT_NAME_LENGTH = 4096;
const MAX_SPLIT_CROSSING_PROBES = 32;
const SPEC_LABEL_END = /^([^\r\n]*) \(\d+(?:\.\d+)?ms\)$/;
const LOAD_MARK = '﹣ \u0000';
const MAX_ROUNDS = 64;

type Outcome = 'found' | 'absent' | 'refused';
type NamesFileWithMultilineScan = NamesFile & { readonly noMultilineChildren: () => boolean };

function hasNoMultilineChildren(namesFile: NamesFile): namesFile is NamesFileWithMultilineScan {
  return 'noMultilineChildren' in namesFile
    && typeof namesFile.noMultilineChildren === 'function'
    && namesFile.noMultilineChildren();
}

export interface FoldedLines {
  readonly lines: readonly string[];
  readonly fileLoads: ReadonlySet<number>;
  readonly loadLimits: readonly number[];
}

export interface CrossingBudget {
  left: number;
  readonly spent: Set<string>;
}

export function crossingBudget(limit = MAX_SPLIT_CROSSING_PROBES): CrossingBudget {
  return { left: limit, spent: new Set() };
}

// One crossing probe per distinct span; a span already paid for is free.
export function spendCrossing(budget: CrossingBudget, start: number, end: number): boolean {
  const key = `${start}:${end}`;
  if (budget.spent.has(key)) return true;
  if (budget.left === 0) return false;
  budget.left -= 1;
  budget.spent.add(key);
  return true;
}

// Node prints a line feed in a file name as is, so the label of its load can span lines that read
// like counts or points. Blank each label that names a file and keep where it started.
export function foldSplitFileLoads(lines: readonly string[], source: ReportLines, namesFile: NamesFile): FoldedLines {
  if (specSummaryBlocks(lines).length < 2) return foldSplitLabels(lines, source, namesFile);
  lookUpShortRecords(lines, source, namesFile);
  const aligned = source.lines.length === lines.length;
  const view = [...lines];
  const covered = lines.map(() => false);
  const loads = new Set<number>();
  const budget = crossingBudget();
  const outcomes = new Map<string, Outcome>();
  const probe = ([start, end]: SpecSpan): Outcome => {
    const known = outcomes.get(`${start}:${end}`);
    if (known !== undefined) return known;
    if (!spendCrossing(budget, start, end)) return 'refused';
    const name = spanName(lines, start, end) ?? '';
    const printed = aligned ? printedSpecName(source.rawSpan(start, end)) : name;
    const outcome = namesReportedFile(namesFile, name, false) || namesReportedFile(namesFile, printed, false) ? 'found'
      : namesReportedFile(namesFile, name) || namesReportedFile(namesFile, printed) ? 'refused' : 'absent';
    outcomes.set(`${start}:${end}`, outcome);
    return outcome;
  };
  const search = (spans: readonly SpecSpan[]): Outcome => {
    let refused = false;
    for (const span of spans) {
      const outcome = probe(span);
      if (outcome === 'found') {
        const [start, end] = span;
        loads.add(start);
        view.fill('', start, end + 1);
        view[start] = LOAD_MARK;
        covered.fill(true, start, end + 1);
        return 'found';
      }
      refused ||= outcome === 'refused';
      if (refused && budget.left === 0) break;
    }
    return refused ? 'refused' : 'absent';
  };
  let unproven = false;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const runs = specRuns(view);
    if (runs.blocks.length < 2 || runs.blocks.some((block) => block.failing)) break;
    const context = spanContext(view, runs, covered);
    const explain = (focus: readonly boolean[]): Outcome => {
      let refused = false;
      for (let position = 0; position < runs.blocks.length - 1 && !(refused && budget.left === 0); position += 1) {
        if (focus[position] !== true && focus[position + 1] !== true) continue;
        const outcome = search(crossingSpans(context, position));
        if (outcome === 'found') return 'found';
        refused ||= outcome === 'refused';
      }
      return refused ? 'refused' : 'absent';
    };
    if (!runs.agree) {
      if (runs.impossible.some(Boolean) && explain(runs.impossible) === 'found') continue;
      break;
    }
    let refused = false;
    const final = runs.blocks.at(-1);
    if (final !== undefined) {
      const before = foldSplitLabels(view, source, namesFile, { left: 0, spent: new Set(budget.spent) }, loads.size > 0);
      const kinds = pointKinds(view, source, namesFile, runs.closers, covered, new Set([...loads, ...before.fileLoads]));
      const relevance = final.framed ? context : {
        ...context,
        runs: {
          ...runs,
          blocks: runs.blocks.map((block, position) => position === runs.blocks.length - 1 ? { ...block, framed: true } : block),
        },
      };
      const candidates = relevantSpans(relevance, kinds, before.loadLimits, true);
      const pointCount = runs.points(0, lines.length);
      const possiblePairs = pointCount * (pointCount - 1) / 2;
      const candidateSearchExceedsBudget = candidates.length > budget.left
        || (candidates.length > 0 && possiblePairs > budget.left);
      const candidateWindow = candidateSearchExceedsBudget && aligned && candidates.length > 0
        ? candidateSeparatorWindow(context, runs.blocks)
        : undefined;
      const clearWorkspace = candidateWindow !== undefined
        && hasNoSeparators(lines, source.lines, candidateWindow[0], candidateWindow[1])
        && hasNoMultilineChildren(namesFile);
      const outcome = search(clearWorkspace ? [] : candidates.toSorted((left, right) =>
        right[1] - right[0] - (left[1] - left[0]) || left[0] - right[0]));
      if (outcome === 'found') continue;
      refused = outcome === 'refused';
    }
    if (runs.deficit.some(Boolean)) {
      const outcome = explain(runs.deficit);
      if (outcome === 'found') continue;
      refused ||= outcome === 'refused';
    }
    unproven = refused;
    break;
  }
  const rest = foldSplitLabels(view, source, namesFile, budget, loads.size > 0);
  const folded = rest.lines.map((line) => (line === LOAD_MARK ? '' : line));
  return {
    lines: folded,
    fileLoads: new Set([...rest.fileLoads, ...loads]),
    loadLimits: unproven ? folded.map(() => Number.MAX_SAFE_INTEGER) : rest.loadLimits,
  };
}

function candidateSeparatorWindow(
  context: ReturnType<typeof spanContext>,
  blocks: ReturnType<typeof specRuns>['blocks'],
): readonly [start: number, end: number] | undefined {
  const final = blocks.at(-1);
  if (final === undefined) return undefined;
  let first = context.lines.length;
  let last = -1;
  for (let position = 0; position < blocks.length - 1; position += 1) {
    const block = blocks[position];
    if (block === undefined) continue;
    for (let start = block.index - 1; start >= 0 && context.chars(start, block.end) <= MAX_SPAN_NAME_LENGTH; start -= 1) {
      if (context.isStart(start)) first = Math.min(first, start);
    }
    for (let end = block.end + 1; end < final.index && context.chars(block.index, end) <= MAX_SPAN_NAME_LENGTH; end += 1) {
      if (context.isEnd(end)) last = Math.max(last, end);
    }
  }
  return first <= last ? [first, last] : undefined;
}

function hasNoSeparators(
  lines: readonly string[],
  rawLines: readonly string[],
  start: number,
  end: number,
): boolean {
  const separators = new Int32Array(end - start + 2);
  for (let index = start; index <= end; index += 1) {
    separators[index - start + 1] = (separators[index - start] ?? 0)
      + Number(/[\\/]/.test(lines[index] ?? '') || /[\\/]/.test(rawLines[index] ?? ''));
  }
  return separators[end - start + 1] === 0;
}

function pointKinds(
  view: readonly string[],
  source: ReportLines,
  namesFile: NamesFile,
  closers: ReadonlySet<number>,
  covered: readonly boolean[],
  loads: ReadonlySet<number>,
): (SpecPointKind | undefined)[] {
  const last = specSummaryBlocks(view).at(-1)?.index ?? 0;
  return view.map((line, index) => {
    if (loads.has(index)) return 'load';
    if (index >= last || covered[index] === true || closers.has(index) || !/^\s*✔ /.test(line)) return undefined;
    const point = specPassingPoint(view, index, namesFile, source.lines[index] ?? '');
    return point === 'test' ? 'test' : point === 'file-load' ? 'load' : undefined;
  });
}

function lookUpShortRecords(lines: readonly string[], source: ReportLines, namesFile: NamesFile): void {
  const aligned = source.lines.length === lines.length;
  lines.forEach((line, index) => {
    if (!line.startsWith('✔ ')) return;
    specPassingPoint(lines, index, namesFile, source.lines[index] ?? '');
    const next = lines[index + 1] ?? '';
    const end = SPEC_POINT_LINE.test(next) ? null : SPEC_LABEL_END.exec(next);
    if (end === null || namesReportedFile(namesFile, `${line.slice('✔ '.length)}\n${end[1] ?? ''}`, false) || !aligned) return;
    namesReportedFile(namesFile, printedSpecName(source.rawSpan(index, index + 1)), false);
  });
}

// With `refusedUnresolved`, a crossing label whose lookup was refused leaves its later points unresolved.
export function foldSplitLabels(
  lines: readonly string[],
  source: ReportLines,
  namesFile: NamesFile,
  budget = crossingBudget(),
  refusedUnresolved = false,
): FoldedLines {
  const folded = [...lines];
  const fileLoads = new Set<number>();
  const closers = specCloserIndexes(lines);
  const surpluses = surplusPointLines(lines, closers);
  const surplus = surpluses.at(-1) ?? 0;
  let skippedFrom = lines.length;
  const ruledOut = new Set<string>();
  const aligned = source.lines.length === lines.length;
  const summaries = new Uint32Array(lines.length + 1);
  lines.forEach((_, index) => {
    summaries[index + 1] = (summaries[index] ?? 0) + Number(summarizedPoints(lines, index) !== undefined);
  });
  // The last line past `after` and before `before` that completes a file name for the label at `start`.
  const labelEnd = (start: number, after: number, before: number, longest: boolean): number | undefined => {
    let label = (lines[start] ?? '').slice('✔ '.length);
    let crossed = 0;
    let crossedSummary = (summaries[after + 1] ?? 0) > (summaries[start + 1] ?? 0);
    let found: number | undefined;
    for (let next = start + 1; next < before && label.length <= MAX_SPLIT_NAME_LENGTH; next += 1) {
      const line = lines[next] ?? '';
      crossedSummary ||= (summaries[next + 1] ?? 0) > (summaries[next] ?? 0);
      if (SPEC_POINT_LINE.test(line)) {
        crossed += 1;
        if (crossed > surplus) break;
      } else if (after > start && (summaries[next + 1] ?? 0) > (summaries[next] ?? 0)) break;
      const end = next > after ? SPEC_LABEL_END.exec(line) : null;
      if (end !== null) {
        if ((crossed > 0 || crossedSummary) && !spendCrossing(budget, start, next)) {
          skippedFrom = Math.min(skippedFrom, next);
          break;
        }
        const name = `${label}\n${end[1] ?? ''}`;
        const printed = printedSpecName(source.rawSpan(start, next));
        if (namesReportedFile(namesFile, name, false) || namesReportedFile(namesFile, printed, false)) {
          found = next;
          if (!longest) break;
        } else if (aligned && !namesReportedFile(namesFile, name) && !namesReportedFile(namesFile, printed)) {
          // Node may have loaded the printed bytes rather than the normalized name, so both must be absent.
          ruledOut.add(`${start}:${next}`);
        } else if (refusedUnresolved && (crossed > 0 || crossedSummary)) {
          skippedFrom = Math.min(skippedFrom, next);
        }
      }
      label = `${label}\n${line}`;
    }
    return found;
  };
  const labels: { readonly start: number; readonly end: number }[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^✔ /.test(lines[index] ?? '')) continue;
    const end = labelEnd(index, index, lines.length, false);
    if (end === undefined) continue;
    labels.push({ start: index, end });
    index = end;
  }
  const foldedPoints = new Set<number>();
  // Longer names are tried only after every label is found, so they spend what the search left over.
  labels.forEach(({ start, end }, position) => {
    const longest = labelEnd(start, end, labels[position + 1]?.start ?? lines.length, true) ?? end;
    fileLoads.add(start);
    for (let next = start + 1; next <= longest; next += 1) {
      const line = lines[next] ?? '';
      if (!SPEC_POINT_LINE.test(line) || closers.has(next)) continue;
      foldedPoints.add(next);
      if (next <= end || !line.startsWith('✔ ')) continue;
      const name = SPEC_LABEL_END.exec(line.slice('✔ '.length))?.[1];
      if (name === undefined) continue;
      if (namesReportedFile(namesFile, name) || namesReportedFile(namesFile, printedSpecName(source.lines[next] ?? ''))) {
        fileLoads.add(next);
      }
    }
    folded.fill('', start, longest + 1);
  });
  const possible = possibleSplitLoads(folded, fileLoads, ruledOut);
  return { lines: folded, fileLoads, loadLimits: unresolvedLoadLimits(surpluses, possible, foldedPoints, skippedFrom) };
}
