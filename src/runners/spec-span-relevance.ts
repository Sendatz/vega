import { crossingSpans, isFeasibleSpan, MAX_SPAN_NAME_LENGTH, type SpanContext, type SpecSpan } from './spec-span-candidates.js';

export type SpecPointKind = 'test' | 'load';

const LABEL_END = /^([^\r\n]*) \(\d+(?:\.\d+)?ms\)$/;
const MAX_RELEVANT_CROSSINGS = 33;

// Spans whose load could leave no report with proof, shortest first. `kinds` marks each line that is a test point
// or a known file load; `limits` are the unresolved load counts by line. Only agreeing reports in a stream that ends
// like one Node run are judged.
export function relevantSpans(
  context: SpanContext,
  kinds: readonly (SpecPointKind | undefined)[],
  limits: readonly number[],
  allowDisjoint = false,
): SpecSpan[] {
  const { lines, runs } = context;
  const { blocks } = runs;
  const final = blocks.at(-1);
  if (blocks.length < 2 || final === undefined || !final.framed || !runs.agree) return [];
  const tests = new Int32Array(lines.length + 1);
  const loads = new Int32Array(lines.length + 1);
  lines.forEach((_, index) => {
    tests[index + 1] = (tests[index] ?? 0) + (kinds[index] === 'test' ? 1 : 0);
    loads[index + 1] = (loads[index] ?? 0) + (kinds[index] === 'load' ? 1 : 0);
  });
  const count = (prefix: Int32Array, from: number, to: number) => (prefix[to] ?? 0) - (prefix[from] ?? 0);
  // A run short of points cannot stand alone, so its proof does not count.
  const proof = blocks.map((block, position) => {
    const from = runs.runStart(position);
    const extra = Math.max(0, runs.points(from, block.index) - block.count);
    return !runs.deficit[position] && count(tests, from, block.index) > 0
      && block.pass > count(loads, from, block.index) + Math.max(extra, limits[block.end] ?? 0);
  });
  const firstProof = proof.indexOf(true);
  const lastProof = proof.lastIndexOf(true);
  // A run with no real test is loads only, and Node prints a test-less file's output before its load,
  // so that run ends with a load line right before its summary.
  const lastLine = (before: number) => {
    for (let line = before - 1; line >= 0; line -= 1) if (context.covered(line, line) || lines[line] !== '') return line;
    return -1;
  };
  const relevant = ([start, end]: SpecSpan) => {
    const first = runs.blockAfter(start);
    const closingAt = runs.blockAfter(end);
    const closing = blocks[closingAt];
    if (allowDisjoint && firstProof >= 0) {
      const block = blocks[firstProof];
      const from = runs.runStart(firstProof);
      if (block !== undefined && start < block.index && end > block.end
        && count(tests, from, Math.max(from, start)) === 0) return true;
    }
    if (closing === undefined || (firstProof >= 0 && (firstProof < first || lastProof > closingAt))) return false;
    const tail = lastLine(closing.index);
    if (tail < 0 || (!context.covered(tail, tail) && tail !== end && !LABEL_END.test(lines[tail] ?? ''))) return false;
    if (closing.count === 1 && tail !== end) return false;
    const from = runs.runStart(first);
    if (count(tests, from, closing.index) - count(tests, start, end + 1) === 0) return true;
    const extra = runs.points(from, closing.index) - runs.points(start, end + 1) + 1 - closing.count;
    return closing.pass <= 1 + count(loads, from, closing.index) - count(loads, start, end + 1) + extra;
  };
  const found = new Map<string, SpecSpan>();
  const addCrossings = (position: number, include: (span: SpecSpan) => boolean, bounded: boolean) => {
    for (const span of crossingSpans(context, position, false)) {
      if (include(span)) found.set(`${span[0]}:${span[1]}`, span);
      if (bounded && found.size >= MAX_RELEVANT_CROSSINGS) return;
    }
  };
  const anchor = blocks[Math.min(firstProof, blocks.length - 2)];
  if (firstProof < 0) {
    if (allowDisjoint) {
      for (const position of blocks.keys()) {
        addCrossings(position, () => true, true);
        if (found.size >= MAX_RELEVANT_CROSSINGS) break;
      }
    } else {
      for (const position of blocks.keys()) {
        for (const span of crossingSpans(context, position)) if (relevant(span)) found.set(`${span[0]}:${span[1]}`, span);
      }
    }
  } else if (anchor !== undefined && allowDisjoint) {
    const proofBlock = blocks[firstProof];
    const proofStart = runs.runStart(firstProof);
    const previous = firstProof - 1;
    if (previous >= 0 && proofBlock !== undefined) {
      addCrossings(previous, ([start, end]) =>
        start < proofBlock.index && end >= proofStart
        && count(tests, Math.max(start, proofStart), Math.min(end + 1, proofBlock.index)) > 0, false);
    }
    const boundary = Math.min(firstProof, blocks.length - 2);
    addCrossings(boundary, relevant, false);
  } else if (anchor !== undefined) {
    const latestStart = anchor.index - 1;
    const earliestEnd = Math.max(anchor.end + 1, lastProof > 0 ? (blocks[lastProof - 1]?.end ?? 0) + 1 : 0);
    const reach = MAX_SPAN_NAME_LENGTH + 64;
    for (let start = latestStart; start >= 0 && context.chars(start, earliestEnd) <= reach; start -= 1) {
      if (!context.isStart(start)) continue;
      for (let end = earliestEnd; end < final.index && context.chars(start, end) <= reach; end += 1) {
        if (isFeasibleSpan(context, start, end) && relevant([start, end])) found.set(`${start}:${end}`, [start, end]);
      }
    }
  }
  return [...found.values()].sort((a, b) => a[1] - a[0] - (b[1] - b[0]) || a[0] - b[0]);
}
