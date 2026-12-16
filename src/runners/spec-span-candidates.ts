import type { SpecRuns } from './spec-summary-blocks.js';

export type SpecSpan = readonly [start: number, end: number];

export const MAX_SPAN_NAME_LENGTH = 4096;
const MAX_SPANS_PER_BLOCK = 4096;
const LABEL_END = /^([^\r\n]*) \(\d+(?:\.\d+)?ms\)$/;

export interface SpanContext {
  readonly lines: readonly string[];
  readonly runs: SpecRuns;
  readonly chars: (from: number, to: number) => number;
  readonly covered: (from: number, to: number) => boolean;
  readonly isStart: (line: number) => boolean;
  readonly isEnd: (line: number) => boolean;
}

export function spanContext(lines: readonly string[], runs: SpecRuns, covered: readonly boolean[] = []): SpanContext {
  const chars = new Float64Array(lines.length + 1);
  const hidden = new Int32Array(lines.length + 1);
  lines.forEach((line, index) => {
    chars[index + 1] = (chars[index] ?? 0) + line.length + 1;
    hidden[index + 1] = (hidden[index] ?? 0) + (covered[index] === true ? 1 : 0);
  });
  const isCovered = (from: number, to: number) => (hidden[to + 1] ?? 0) - (hidden[from] ?? 0) > 0;
  return {
    lines,
    runs,
    chars: (from, to) => (chars[to + 1] ?? 0) - (chars[from] ?? 0),
    covered: isCovered,
    isStart: (line) => !isCovered(line, line) && (lines[line] ?? '').startsWith('✔ '),
    isEnd: (line) => !isCovered(line, line) && LABEL_END.test(lines[line] ?? ''),
  };
}

// The file name Node printed if lines start..end are one load: the label without its mark and timing.
export function spanName(lines: readonly string[], start: number, end: number): string | undefined {
  const last = LABEL_END.exec(lines[end] ?? '');
  if (!(lines[start] ?? '').startsWith('✔ ') || last === null || end <= start) return undefined;
  return [(lines[start] ?? '').slice('✔ '.length), ...lines.slice(start + 1, end), last[1] ?? ''].join('\n');
}

// One load from start to end hides every block inside it; the run it ends in must keep enough points for its count.
export function isFeasibleSpan(context: SpanContext, start: number, end: number): boolean {
  const { lines, runs } = context;
  if (!context.isStart(start) || !context.isEnd(end) || context.covered(start, end)) return false;
  const nameLength = context.chars(start, end - 1) - '✔ '.length + (LABEL_END.exec(lines[end] ?? '')?.[1]?.length ?? 0);
  if (nameLength > MAX_SPAN_NAME_LENGTH) return false;
  const first = runs.blockAfter(start);
  const closingAt = runs.blockAfter(end);
  const closing = runs.blocks[closingAt];
  const lastInside = runs.blocks[closingAt - 1];
  if (closingAt <= first || closing === undefined || lastInside === undefined || lastInside.end >= end) return false;
  if (runs.blocks.slice(first, closingAt).some((block) => block.failing)) return false;
  return runs.points(runs.runStart(first), closing.index) - runs.points(start, end + 1) + 1 >= closing.count;
}

// Spans that cross the block at `position`, shortest first. Starts and ends are tried nearest the block first.
export function crossingSpans(context: SpanContext, position: number, requireFeasible = true): SpecSpan[] {
  const { runs } = context;
  const block = runs.blocks[position];
  const last = runs.blocks.at(-1);
  if (block === undefined || last === undefined || block === last) return [];
  const starts: number[] = [];
  for (let line = block.index - 1; line >= 0 && context.chars(line, block.end) <= MAX_SPAN_NAME_LENGTH; line -= 1) {
    if (context.isStart(line)) starts.push(line);
  }
  const ends: number[] = [];
  for (let line = block.end + 1; line < last.index && context.chars(block.index, line) <= MAX_SPAN_NAME_LENGTH; line += 1) {
    if (context.isEnd(line)) ends.push(line);
  }
  const spans: [number, number][] = [];
  for (const start of starts) {
    for (const end of ends) {
      if (context.chars(start, end) > MAX_SPAN_NAME_LENGTH + 64 || spans.length >= MAX_SPANS_PER_BLOCK) break;
      if (!requireFeasible || isFeasibleSpan(context, start, end)) spans.push([start, end]);
    }
  }
  return spans.sort((a, b) => a[1] - a[0] - (b[1] - b[0]) || a[0] - b[0]);
}
