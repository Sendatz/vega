import ts from 'typescript';
import type { LineRange } from '../types.js';

interface AssertionSite {
  readonly location: string;
  readonly first: number;
  readonly last: number;
  readonly startColumn: number;
  readonly bangColumn: number;
}

interface UnchangedLine {
  readonly baseIndex: number;
  readonly run: number;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: |$)/;
const FILE_METADATA = /^(?:index|old mode|new mode|new file mode|deleted file mode) /;

function physicalLines(text: string): readonly string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function lineIndex(lineStarts: readonly number[], position: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((lineStarts[middle] ?? 0) <= position) low = middle;
    else high = middle - 1;
  }
  return low;
}

function unchangedLines(
  base: readonly string[], current: readonly string[], unifiedDiff: string,
): ReadonlyMap<number, UnchangedLine> | undefined {
  const rows = unifiedDiff.split('\n');
  if (rows.pop() !== '') return undefined;
  const mapping = new Map<number, UnchangedLine>();
  let row = 0;
  let baseCursor = 0;
  let currentCursor = 0;
  let run = 0;

  function mapUnchanged(baseEnd: number, currentEnd: number): boolean {
    const length = currentEnd - currentCursor;
    if (length < 0 || baseEnd - baseCursor !== length) return false;
    if (baseEnd > base.length || currentEnd > current.length) return false;
    for (let offset = 0; offset < length; offset += 1) {
      if (base[baseCursor + offset] !== current[currentCursor + offset]) return false;
      mapping.set(currentCursor + offset, { baseIndex: baseCursor + offset, run });
    }
    run += 1;
    return true;
  }

  function consume(marker: '-' | '+', lines: readonly string[], start: number, count: number): boolean {
    for (let index = start; index < start + count; index += 1) {
      const text = rows[row];
      if (text?.startsWith(marker) !== true) return false;
      row += 1;
      const unterminated = rows[row]?.startsWith('\\ ') === true;
      if (unterminated) row += 1;
      if (lines[index] !== `${text.slice(1)}${unterminated ? '' : '\n'}`) return false;
    }
    return true;
  }

  if (rows.length > 0) {
    if (rows[row]?.startsWith('diff --git ') !== true) return undefined;
    row += 1;
    while (FILE_METADATA.test(rows[row] ?? '')) row += 1;
    if (rows[row]?.startsWith('--- ') !== true || rows[row + 1]?.startsWith('+++ ') !== true) return undefined;
    row += 2;
    if (row === rows.length) return undefined;
  }

  while (row < rows.length) {
    const header = HUNK_HEADER.exec(rows[row] ?? '');
    if (header === null) return undefined;
    row += 1;
    const baseCount = Number(header[2] ?? 1);
    const currentCount = Number(header[4] ?? 1);
    if (baseCount === 0 && currentCount === 0) return undefined;
    const baseStart = Number(header[1]) - (baseCount === 0 ? 0 : 1);
    const currentStart = Number(header[3]) - (currentCount === 0 ? 0 : 1);
    if (!mapUnchanged(baseStart, currentStart)) return undefined;
    if (!consume('-', base, baseStart, baseCount)) return undefined;
    if (!consume('+', current, currentStart, currentCount)) return undefined;
    baseCursor = baseStart + baseCount;
    currentCursor = currentStart + currentCount;
  }
  return mapUnchanged(base.length, current.length) ? mapping : undefined;
}

function assertionSites(
  file: string, text: string, lines: readonly string[],
): readonly AssertionSite[] | undefined {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const parsed = 'parseDiagnostics' in source && Array.isArray(source.parseDiagnostics)
    && source.parseDiagnostics.length === 0;
  if (!parsed) return undefined;
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length;
  }
  const sites: AssertionSite[] = [];
  function visit(node: ts.Node): void {
    const bang = node.getEnd() - 1;
    if (ts.isNonNullExpression(node) && text[bang] === '!') {
      const start = node.getStart(source);
      const first = lineIndex(lineStarts, start);
      const last = lineIndex(lineStarts, bang);
      const { line, character } = source.getLineAndCharacterOfPosition(bang);
      sites.push({
        location: `${line + 1}:${character + 1}`,
        first,
        last,
        startColumn: start - (lineStarts[first] ?? 0),
        bangColumn: bang - (lineStarts[last] ?? 0),
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return sites;
}

function siteKey(first: number, last: number, { startColumn, bangColumn }: AssertionSite): string {
  return `${first}:${startColumn}:${last}:${bangColumn}`;
}

function withoutChanged(
  mapping: ReadonlyMap<number, UnchangedLine>, changedLines: readonly LineRange[], lineCount: number,
): ReadonlyMap<number, UnchangedLine> {
  const untouched = new Map(mapping);
  for (const { start, end } of changedLines) {
    for (let line = Math.max(start, 1); line <= Math.min(end, lineCount); line += 1) untouched.delete(line - 1);
  }
  const runs = new Map<number, UnchangedLine>();
  let run = 0;
  for (let index = 0; index < lineCount; index += 1) {
    const line = untouched.get(index);
    if (line === undefined) continue;
    const previous = untouched.get(index - 1);
    if (previous?.run !== line.run) run += 1;
    runs.set(index, { baseIndex: line.baseIndex, run });
  }
  return runs;
}

export function matchingAssertionLocations(
  file: string, base: string, current: string, changedLines: readonly LineRange[], unifiedDiff: string,
): ReadonlySet<string> {
  const matches = new Set<string>();
  const baseLines = physicalLines(base);
  const currentLines = physicalLines(current);
  const mapping = unchangedLines(baseLines, currentLines, unifiedDiff);
  if (mapping === undefined) return matches;
  const baseSites = assertionSites(file, base, baseLines);
  const currentSites = assertionSites(file, current, currentLines);
  if (baseSites === undefined || currentSites === undefined) return matches;
  const available = new Set(baseSites.map((site) => siteKey(site.first, site.last, site)));
  const untouched = withoutChanged(mapping, changedLines, currentLines.length);
  for (const site of currentSites) {
    const first = untouched.get(site.first);
    const last = untouched.get(site.last);
    if (first === undefined || last === undefined || first.run !== last.run) continue;
    if (available.has(siteKey(first.baseIndex, last.baseIndex, site))) matches.add(site.location);
  }
  return matches;
}
