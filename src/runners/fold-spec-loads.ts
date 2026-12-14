import { namesReportedFile, type NamesFile } from './report-files.js';
import type { splitReportLines } from './report-lines.js';
import { possibleSplitLoads, unresolvedLoadLimits } from './possible-split-loads.js';
import { SPEC_POINT_LINE, printedSpecName, specCloserIndexes, summarizedPoints, surplusPointLines } from './spec-shape.js';

type ReportLines = ReturnType<typeof splitReportLines>;

const MAX_SPLIT_NAME_LENGTH = 4096;
const MAX_SPLIT_CROSSING_PROBES = 32;
const SPEC_LABEL_END = /^(.*) \(\d+(?:\.\d+)?ms\)$/;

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
  return foldSplitLabels(lines, source, namesFile);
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
      const end = next > after ? SPEC_LABEL_END.exec(line) : null;
      if (end !== null) {
        if (crossed > 0 && !spendCrossing(budget, start, next)) {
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
        } else if (refusedUnresolved && crossed > 0) {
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
