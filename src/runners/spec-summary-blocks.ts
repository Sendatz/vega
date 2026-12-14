import { SPEC_POINT_LINE, specCloserIndexes, summarizedPoints } from './spec-shape.js';

const COUNT_LINE = /^ℹ\s+(tests|suites|pass|fail|cancelled|skipped|todo)\s+(\d+)\s*$/;

export interface SpecSummaryBlock {
  readonly index: number;
  readonly end: number;
  readonly count: number;
  readonly pass: number;
  readonly totals: string;
  readonly failing: boolean;
  readonly framed: boolean;
}

export interface SpecRuns {
  readonly blocks: readonly SpecSummaryBlock[];
  readonly closers: ReadonlySet<number>;
  readonly points: (from: number, to: number) => number;
  readonly runStart: (position: number) => number;
  readonly blockAfter: (line: number) => number;
  readonly deficit: readonly boolean[];
  readonly impossible: readonly boolean[];
  readonly agree: boolean;
}

export function specSummaryBlocks(lines: readonly string[]): SpecSummaryBlock[] {
  const blocks: SpecSummaryBlock[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^ℹ\s+tests\s/.test(lines[index] ?? '')) continue;
    const count = summarizedPoints(lines, index);
    if (count === undefined) continue;
    const end = index + (/^ℹ\s+suites\s/.test(lines[index + 1] ?? '') ? 6 : 5);
    const values = new Map<string, number>();
    for (const line of lines.slice(index, end + 1)) {
      const match = COUNT_LINE.exec(line);
      if (match !== null) values.set(match[1] ?? '', Number(match[2]));
    }
    const value = (key: string) => values.get(key) ?? 0;
    blocks.push({
      index,
      end,
      count,
      pass: value('pass'),
      totals: ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'].map(value).join(','),
      failing: value('fail') > 0 || value('cancelled') > 0,
      framed: (lines[end + 1] ?? '').startsWith('ℹ duration_ms '),
    });
    index = end;
  }
  return blocks;
}

export function specRuns(lines: readonly string[]): SpecRuns {
  const blocks = specSummaryBlocks(lines);
  const closers = specCloserIndexes(lines);
  const prefix = new Int32Array(lines.length + 1);
  lines.forEach((line, index) => {
    prefix[index + 1] = (prefix[index] ?? 0) + (SPEC_POINT_LINE.test(line) && !closers.has(index) ? 1 : 0);
  });
  const points = (from: number, to: number) => (prefix[to] ?? 0) - (prefix[from] ?? 0);
  const runStart = (position: number) => (position === 0 ? 0 : (blocks[position - 1]?.end ?? -1) + 1);
  const blockAfter = (line: number) => {
    let low = 0;
    let high = blocks.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((blocks[middle]?.index ?? 0) > line) high = middle;
      else low = middle + 1;
    }
    return low;
  };
  const deficit = blocks.map((block, position) => points(runStart(position), block.index) < block.count);
  const lastFramed = blocks.at(-1)?.framed === true;
  const impossible = blocks.map((block, position) =>
    Boolean(deficit[position]) || (lastFramed && position < blocks.length - 1 && !block.framed));
  const agree = blocks.every((block) => block.totals === blocks[0]?.totals);
  return { blocks, closers, points, runStart, blockAfter, deficit, impossible, agree };
}
