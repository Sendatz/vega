import { integer } from './report-counts.js';

export const SPEC_POINT_LINE = /^\s*[▶✔✖﹣] /;
const SPEC_LABEL_PREFIX = /^(?:\x1b\[32m)?✔ /;
const SPEC_LABEL_DURATION = / (?:\x1b\[90m)?\(\d+(?:\.\d+)?ms\)(?:\x1b\[39m)*$/;

// The name as printed, without the reporter's own colors, for a file name that holds ANSI codes.
export function printedSpecName(rawText: string): string {
  return rawText.replace(SPEC_LABEL_PREFIX, '').replace(SPEC_LABEL_DURATION, '');
}

// The spec reporter repeats a suite's name on its closing line, which reads like a passing point.
export function specCloserIndexes(lines: readonly string[]): ReadonlySet<number> {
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
export function summarizedPoints(lines: readonly string[], index: number): number | undefined {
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
export function surplusPointLines(lines: readonly string[], closers: ReadonlySet<number>): readonly number[] {
  let surplus = 0;
  return lines.map((line, index) => {
    if (!closers.has(index)) surplus += SPEC_POINT_LINE.test(line) ? 1 : -(summarizedPoints(lines, index) ?? 0);
    return surplus;
  });
}
